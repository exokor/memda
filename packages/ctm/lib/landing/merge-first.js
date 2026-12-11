'use strict';
// merge first — admission for one queued job, then ONE verifier for the target's newest tip.
//
// Admission is a clean merge onto main's tip + a proof PASS for the member's tip from its own
// commit gate + the lint phases on the merged tree + the lint base check; admitted → main
// advances. A single verifier gates main's newest tip only (intermediate tips skipped). This uses the
// EXISTING runner, the proof store and a
// `refs/landing/validated/<target>` fence — not the eventual-progress foundations — and
// fix-forward rather than auto-revert. Nothing here wires in eventual-*, certification, a
// candidate store or a journal.
//
// What is REUSED rather than re-implemented:
//   * (a) the train's own merge code — `train.buildTrain`, literally what `runBatchOnce` builds a
//     one-member chain with (`git merge-tree` + the fast-forward shortcut);
//   * (b) the proof lookup `bin/land.js#runJobInner` and `fastPathApplies` read a member's tip
//     through — `proof.proofChain(base, tip)` under `gatesHash(config.gates)`, unchanged;
//   * (c) the lint phases — `triage.rerunLintsInWorktree`, the same launcher the base rerun and the
//     culprit scan use, so a lint is started by exactly one piece of code; the chain it is handed is
//     the gate's own (`node <bin>/lint-parallel.js --config lint/lint-chain.json`, once per project
//     directory from `failure-identity.PHASE_PROJECT` — the layout-derived phase table the base rerun
//     already reads, so nothing here spells a directory name);
//   * (d) the base check — `triage.lintClassification` over a `rerunLintsInWorktree` run on the
//     member's own base, so a lint main is already red on can never eject a member; the
//     eject itself is `queue.ejectMembers` with `culprit.wakeText`/`rerunCommand`;
//   * (e) the COMBINATION test pass — the SAME landing gate the
//     gate-first path runs (`config.gates` through `gate.runGate`), on the train commit, cache ON
//     (`mergedTreeTests`). It runs after the lint pass and before anything lands, so a lint-clean
//     combination that is red is never admitted; the post-merge verifier below is unchanged.
//   * the landing — `train.landTrain`, the same CAS (and the same `cas_lost`/`target_dirty` errors)
//     the PASS path uses. Nothing here writes a requeue policy: a refusal is handed back to the
//     caller, which is where the hold and the existing requeue live.
//
// The verifier is the ONE piece of concurrency, and it is deliberately the smallest correct one: a
// single run started by `verifierTick` and never awaited by it, so the drain loop keeps taking and
// admitting jobs WHILE the gate works. The gate is already a child process the event loop
// polls (`train.runShell` spawns `/bin/sh`, never `spawnSync`), so no thread, timer or second runner
// is introduced — only a promise the loop awaits when there is nothing left to admit. While that run
// is in flight the runner KEEPS its lease (`verifierInFlight`/`idleWait`):
// an empty queue with a verifier running is not "this runner is done", and releasing the lease there
// is what let a second runner start the same run in the same dir.
const fs = require('fs');
const path = require('path');

const queue = require('./queue');
const train = require('./train');
const targetDirty = require('./target-dirty'); // the loud land-first fallback signal
// The `.ctm.json#landing.refresh[]` pass the admission must run before it decides (its own module:
// this file is at its function-size budget, and the pass is one self-contained question).
const mergeFirstRefresh = require('./merge-first-refresh');
const proof = require('./proof');
const gate = require('./gate');
const triage = require('./triage');
const failureIdentity = require('./failure-identity');
const failureAttribution = require('./failure-attribution'); // the run's identities + the files an uncovered phase named
const culprit = require('./culprit');
const autoRevert = require('./auto-revert'); // The red-verify policy
const lintCache = require('./lint-cache');
const { lintFacts } = require('./lint-facts'); // The row's lint provenance
const landingWindow = require('./window');
const verifierClaim = require('./verifier-claim'); // handoff fix: the run's cross-process claim
const { loadTargetLandingConfig, gatesHash } = require('./config');
const { revParse, revParseOrNull, isAncestor, runGitRaw } = require('./git');
const { boolFlag, intFlag } = require('../env-flags');
const { refuseIfUnloadable } = require('./module-load-smoke'); // Load smoke before the CAS
const fence = require('./fence'); // hand-split for the file-size cap: the validated-tip fence
const { accountFor, accountedRuleSet, triageBudgetSkipped } = require('./fence-decision'); // The accounted rows an `advance_accounted` records in fence-state.json; a triage-budget skip reuses the same set
// The fence's MOVER + WRITER with the two concurrency fixes (own module: this file is at its cap).
const { advanceValidated, observeFence, partitionAdmitted } = require('./fence-advance');
// The flags.
// Land-first only ever NARROWS what admission checks (the proof chain and the merged-tree lints), so
// every branch below is a no-op with `LAND_FIRST=0` — today's merge-first admission, byte for byte.
const landFirst = require('./land-first');
// The DRAW LOOP (`admitMembers`) and the target-conflict HOLD helper live in their
// own module — this file is on its 1500-line cap. It requires only `./config` at load and reaches this
// module LAZILY inside `admitMembers`, so this top-level edge is acyclic.
const admissionDraw = require('./admission-draw');
const quarantineFastAdmit = require('./quarantine-fast-admit'); // The ledger-only-quarantine admission predicate
// The gate-first train's own single-flight record. `busy()` is read — never awaited — so the
// verifier simply declines a tick while a gate is in flight. No cycle: train-async.js requires no
// landing module that requires this one.
const trainAsync = require('./train-async');
// The verifier's tip rerun (its own module: this file is at its function-size budget, and a rerun is one
// self-contained question). One call in `runVerifier`; see the module header for the rule it decides.
const verifierTipRerun = require('./verifier-tip-rerun');
const holdProbe = require('./verifier-hold-probe'); // Hold probe
const verifierFailFast = require('./verifier-fail-fast'); // fail-fast on a clean V; a cut run never advances
// The main-red ledger's closure for a verifier run (its own module).
const mainRedClose = require('./main-red-close');
const quarantineIdentity = require('./quarantine-identity'); // The four coverage sources the accounted red reads — the tip/head quarantine ledgers, the unbounded open main-red debt and the open fix-requests — gathered in ONE call (its own module — this file is at its cap)
const chainedPlanBase = require('./chained-plan-base'); // The chained plan base and the narrowing skip (its own module: this file is at its 1500-line cap)
const verifyQuarantine = require('./verify-quarantine'); // The verifier waits for its OWN auto-quarantine, and re-checks main before the gate (its own module: this file is at its cap)
// One self-contained verifier helper (`sampleQueueDepth`) moved out to make room for the abort hook (its own module: this file is at its 1500-line cap).
const { sampleQueueDepth } = require('./merge-first-verify-helpers');
// The combination test pass and the run-log readers it shares with the verifier (their own module:
// this file is at its 1500-line cap). Land-first turns the admission pass OFF by default (`testsEnabled`).
const mergeFirstTests = require('./merge-first-tests');
const { testsEnabled, testsRow, combinationToTest, mergedTreeTests, logSizeOrZero, readLogText, lintInconclusiveCount, inconclusiveExhausted, INCONCLUSIVE_LIMIT } = mergeFirstTests;
// "The gate never ran a test" predicate, its retry bound and fresh retry dir (own module).
const verifierUnmeasured = require('./verifier-unmeasured');
const {
  validatedRef,
  admissionMode,
  admissionEnabled,
  fenceEnabled,
  fenceTip,
  originHalfTip,
  validatedTip,
  fenceDecision,
  FENCE_HOLD_REASONS,
  fenceHoldReason,
  bootstrapValidated,
  bootstrapFence,
  landedChain,
  FENCE_STALE_MS,
  FENCE_STALE_RUNS,
  fenceStaleMs,
  fenceStatePath,
  readFenceState,
  noteFenceObservation,
  fenceStaleness,
  alarmFenceStale,
  shortSha,
  statusLines,
} = fence;
// The lint chain a tree carries (`LINT_PHASES`, `lintChain`): its own module, re-exported below.
const { LINT_PHASES, lintChain } = require('./lint-chain-tree');
// The ONE immediate decision per held
// FAIL, and its side-effecting half. `never-block.js` is pure; `never-block-settle.js` takes the verdict
// recorder as an injected dep (see the call site), so this pair is not a dependency-lint cycle.
const neverBlock = require('./never-block');
const neverBlockSettle = require('./never-block-settle');
const streamRed = require('./stream-red'); // provisional quarantine_fix requests while a verify runs (its own module — this file is at its cap)
// Part 2 of the pre-commit-miss record: WHY the fast pre-commit did not catch this FAIL's identities.
const selectionMiss = require('./selection-miss');
// The two headers the admission's lint runs append to the job log under, so a reader can tell the
// merged-tree run from the base run (triage's own header is `[triage] lint rerun on base `).
const ADMISSION_LINT_HEADER = '[test-gate] admission lint ';
const BASE_LINT_HEADER = '[test-gate] admission lint on base ';

// --- The one fence decision ---------------------------------------------------------------

// The identities a FAIL INTRODUCED — T's log minus what V already reproduces (`newIdentities` with V
// standing in for the base). `null` means the decision CANNOT be made from a classification:
// the run did not fail, there is no V to be base-red AT, or the triage did not reach a verdict. An
// unmeasured FAIL is never a clean one — a "FAIL with no parseable identity" holds the fence and
// shows up as STALE rather than certifying a tip nobody measured.
async function classifiedNewIdentities({ ctx, due, workdir, logText, verdict }) {
  if (verdict !== 'FAIL' || !due.validated) return null;
  const jobId = verifierJobId(due.target, due.tip);
  try {
    const classified = await newIdentities({
      ctx, config: due.config, workdir, base: due.validated, logText, jobId,
    });
    // The base it was measured against travels with it: ONE classification serves both the fence
    // decision and `settleCulprit` (the cost assertion counts the test runs), and only a classification measured
    // against the same base may be reused.
    return { ...classified, base: due.validated };
  } catch (error) {
    /* REPORT: a classification that threw is not a verdict about main — the fence holds, and the scan
       reports itself unrunnable exactly as it did before this change */
    return { triaged: { skipped: error.code || error.message }, identities: [], base: due.validated, threw: true };
  }
}

// --- (c) the lint chain ---------------------------------------------------------------------------

// One failed chain entry as a failure IDENTITY — the shape `failure-identity.identitiesFromLog`
// builds for a lint row, so `triage.lintClassification` (the base check) and `culprit.rerunCommand`
// (the rerun command on the verdict record) read it without knowing which run produced it.
function lintIdentity(entry, run) {
  const output = run && typeof run.output === 'string' ? run.output : '';
  return {
    kind: 'lint',
    phase: entry.phase,
    key: entry.cmd,
    project: entry.dir,
    detail: failureIdentity.violationLines(output),
  };
}

// One lint pass in a worktree of the caller's choosing, through the shared launcher. Everything about
// the run — the project directory, the scratch output, the timeout, the abort — belongs to
// `triage.rerunLintsInWorktree`; this only names the worktree and hands back the result.
function runLints({ workdir, config, root, jobId, commit, dir, entries, signal, header, env = null }) {
  return triage.rerunLintsInWorktree(workdir, {
    dir,
    commit,
    lints: entries,
    root,
    jobId,
    signal,
    env, // The warm precompute passes its background-tenant env; admission passes none
    cachePaths: Array.isArray(config.cachePaths) ? config.cachePaths : [],
    timeoutMs: triage.admissionLintTimeoutMs(config),
    header,
  });
}

// (c): the lint phases on the MERGED tree — the train commit `builtTrain.train`, which is what would be
// landed. A tree with no chain at all runs no phase and admits (there is nothing to be red on).
//
// The merged tree is looked up in the lint cache under the chain digest BEFORE any process is
// spawned, and what a live run reached is written back. Two things the cache must never say:
//   * a partial record is not a verdict for the whole chain — `lintCache.coversChain` refuses it, so a
//     record a culprit probe left (one phase) never stands in for phases it never ran;
//   * a run that did not finish is not a phase status at all: it is reported as `inconclusive`, which
//     reads as "this train judged nobody" — a requeue, never an ejection. That includes the
//     gate's INCONCLUSIVE exit (rc 3, `triage.isInconclusiveStatus`): an admission slot wait that
//     expired runs no lint at all, so it is as much "judged nobody" as a timeout (see `splitChainRuns`).
// The ONE "nothing ran" result: the tree carries no chain, or land-first skipped the pass
// entirely. Every reader downstream already handles it — `failures`/`inconclusive` are empty, so
// `classifyLintFailures` is never reached, the eject path is never reached, and `recordAdmission`
// writes the chain's phases with `ran: false` saying none of them executed.
function noLints(entries) {
  return { ran: false, entries, failures: [], inconclusive: [], logPath: null, seconds: 0, cached: false, digest: null };
}

async function mergedTreeLints({ workdir, config, root, jobId, commit, trainsRoot, signal, env = null }) {
  const entries = await lintChain(workdir);
  if (!entries.length) return noLints(entries);
  const digest = await lintCache.chainDigest(workdir, entries);
  const tree = lintCache.treeOf(workdir, commit);
  const cached = tree ? lintCache.readLintCache(root, tree, digest) : null;
  if (lintCache.coversChain(entries, cached)) {
    const { failures: badRuns, inconclusive } = lintCache.splitChainRuns(entries, (entry) => lintCache.runFromPhase(cached.phases[entry.phase]));
    const failures = badRuns.map(({ entry, run }) => lintIdentity(entry, run));
    return { ran: true, cached: true, digest, entries, failures, inconclusive, logPath: null, seconds: 0 };
  }
  const run = await runLints({
    workdir,
    config,
    root,
    jobId,
    commit,
    dir: train.trainDirFor(trainsRoot, `admit-${jobId}`),
    entries,
    signal,
    env,
    header: ADMISSION_LINT_HEADER,
  });
  // The ONE reading of a run's exit status: a phase that timed out, errored or exited with the
  // gate's INCONCLUSIVE code judged nothing (`lintCache.splitChainRuns`), so it is never a failure here.
  const { failures: badRuns, inconclusive } = lintCache.splitChainRuns(entries, (entry) => run.runs.get(triage.runKey(entry)));
  const failures = badRuns.map(({ entry, run: result }) => lintIdentity(entry, result));
  lintCache.storePhases(root, tree, digest, entries.map((entry) => ({ phase: entry.phase, run: run.runs.get(triage.runKey(entry)) })));
  const timedOut = [...run.runs.values()].some((result) => result.timedOut); // A phase killed at the bound (unlike `inconclusive`, which also counts spawn errors)
  return { ran: true, cached: false, digest, entries, failures, inconclusive, logPath: run.logPath, seconds: run.seconds, aborted: run.aborted, timedOut, boundMs: triage.admissionLintTimeoutMs(config) }; // The row's own lint provenance (lint-facts.js)
}

// (d): the base check for the lint failures (c) found. A lint base is already red on does not
// block admission; one base does not reproduce is this train's own.
//
// The base tree was very often the PREVIOUS admission's merged tree, so this run is looked up in the same
// cache first, and its own result is written back for the
// next admission's base. A base run that did not finish is `inconclusive` too: the member is
// requeued rather than blamed for a host that could not answer.
async function classifyLintFailures({ workdir, config, root, jobId, base, failures, signal, digest }) {
  const entries = failures.map((identity) => ({ phase: identity.phase, cmd: identity.key }));
  const tree = lintCache.treeOf(workdir, base);
  const cached = digest && tree ? lintCache.readLintCache(root, tree, digest) : null;
  let runs;
  let logPath = null;
  let aborted = false;
  let served = false;
  if (lintCache.coversChain(entries, cached)) {
    runs = new Map(entries.map((entry) => [triage.runKey(entry), lintCache.runFromPhase(cached.phases[entry.phase])]));
    served = true;
  } else {
    const run = await runLints({
      workdir,
      config,
      root,
      jobId,
      commit: base,
      dir: train.baseWorktreeDir(workdir, jobId),
      entries,
      signal,
      header: BASE_LINT_HEADER,
    });
    runs = run.runs;
    logPath = run.logPath;
    aborted = run.aborted;
    lintCache.storePhases(root, tree, digest, entries.map((entry) => ({ phase: entry.phase, run: run.runs.get(triage.runKey(entry)) })));
  }
  const baseRed = [];
  const fresh = [];
  const inconclusive = [];
  for (const identity of failures) {
    const verdict = triage.lintReplayClassification(identity, runs.get(triage.runKey(identity)));
    if (verdict === 'baseRed') baseRed.push(identity);
    else if (verdict === 'inconclusive') inconclusive.push(identity);
    else fresh.push(identity);
  }
  return { baseRed, fresh, inconclusive, aborted, logPath, cached: served };
}

// --- (a)+(b) the admission facts — their own module (lib/landing/admission-facts.js): this file is at
// its 1500-line cap and the cluster is self-contained, with no caller outside the file ----------------

// --- one admission ---------------------------------------------------------------------------------

// The batch switch. On in source (`!== '0'`), read per call; `LAND_ADMIT_BATCH=0` restores the
// one-member-at-a-time admission for every draw.
function admitBatchEnabled() {
  return boolFlag('LAND_ADMIT_BATCH', true);
}

// The other half: a member this call decides NOT to land goes back on the queue — same batch id, so
// the next take resumes the same draw — and is re-admitted on the next iteration. `queue.requeueHalf`
// is the queue's own writer (it moves the ids to the tail and records one metric row per member under
// `reason`); nothing here invents a second way to requeue.
function requeueMembers(ctx, jobs, { batchId, reason }) {
  const list = jobs.filter(Boolean);
  if (!list.length) return [];
  return queue.requeueHalf(ctx.root, list, { batchId, reason }).map((job) => job.id);
}

// The culprit wake, reached from the admission path: the member is ejected `failed` with the lint
// identity and the exact rerun command on its record, through the queue's own eject writer.
function eject(ctx, job, identity, lints, seconds) {
  const wake = culprit.wakeText({ job, identity, rerun: culprit.rerunCommand(identity) });
  const [record] = queue.ejectMembers(ctx.root, [job.id], {
    failingFiles: [identity.key],
    attribution: [job.id],
    logFile: lints.logPath,
    gateSeconds: seconds,
    wake,
  });
  return record;
}

// The landing: ONE `landTrain` CAS for the whole train, then every member on it finishes `landed`
// `admission: 'merge_first'` with the train's own commit, tree and base. The origin half is
// reached exactly once per train, here as in `runSingle`.
//
// `refreshPaths`/`tests` are the admission's own evidence: the owned paths the pass
// regenerated on this train and the combination test pass's verdict (null under land-first, which tests
// AFTER landing), recorded on every ADMITTED row.
async function landTrainMembers({ ctx, config, deps, workdir, token, jobId, base, trainCommit, tree, entries, lints, seconds, rest, landedCommits = null, refreshPaths = null, tests = null, smokeChecked = false }) {
  // The land-first row's extra fields, built once. `proven`/`landFirst` ride the admission
  // row only when the flag is on, so a `LAND_FIRST=0` run writes exactly today's rows.
  const landFirstFields = (entry) => (landFirst.landFirstEnabled()
    ? { proven: Boolean(entry.proven), landFirst: true }
    : {});
  const refusal = smokeChecked ? null : await refuseIfUnloadable({ ctx, deps, workdir, entries, jobId, base, tree, trainCommit, lints, rest, requeueMembers, recordAdmission: require('./admission-facts').recordAdmission }); if (refusal) return refusal; // An unloadable merged tree requeues its members; the target is not touched. `admitTrain` runs this same smoke BEFORE its lint pass and passes `smokeChecked`, so the SMOKE is not run twice on the happy path; a direct caller (tests) still runs it here
  try {
    train.landTrain(workdir, config.target, trainCommit, base, { env: { LAND_TOKEN: token } });
    await targetDirty.clearFallback(ctx.root);
  } catch (error) {
    if (error && (error.code === 'cas_lost' || error.code === 'target_dirty')) {
      deps.progress(`train ${jobId}: merge-first refused (${error.code}); ${entries.length} member(s) take the gate-first path`);
      targetDirty.noteFallback(ctx.root, { error, jobId });
      for (const entry of entries) require('./admission-facts').recordAdmission(ctx.root, entry.job, { status: 'refused', facts: { base, tree, train: trainCommit }, lints, tests, ...landFirstFields(entry) });
      return { settled: [], rest: [...rest, ...entries.map((entry) => entry.job)], requeued: [] };
    }
    throw error;
  }
  const settled = [];
  const now = queue.nowIso();
  for (const entry of entries) {
    const job = entry.job;
    // The member's OWN commit in the train's chain — `builtTrain.members[i]` is
    // `builtTrain.chain[i]`. A train commit is shared by every member (`train: trainCommit`), so
    // without this the post-merge culprit scan can only ever name the last member of a train.
    const chainCommit = landedCommits && landedCommits.get(job.id);
    const record = queue.finishJob(ctx.root, job.id, {
      state: 'landed',
      reason: 'merge_first',
      admission: 'merge_first',
      base,
      tree,
      train: trainCommit,
      verdict: 'ADMITTED',
      proof: entry.proof,
      gate: null,
      ...(chainCommit ? { landedCommit: chainCommit } : {}),
      ...(landFirst.landFirstEnabled() ? { landFirst: true } : {}),
      timestamps: { ...job.timestamps, gated: now, landed: now },
    });
    settled.push(record);
    recordAdmitted(job.id, chainCommit || trainCommit); // the commit that put this job on the target (its own chain commit, else the train commit)
    require('./admission-facts').recordAdmission(ctx.root, job, {
      status: 'landed',
      facts: { base, tree, train: trainCommit, proof: entry.proof },
      lints,
      seconds,
      refreshPaths,
      tests,
      ...landFirstFields(entry),
    });
    const landFirstNote = landFirst.landFirstEnabled() ? `; land-first: proof not required${lints.ran ? '' : ', no lints'}` : '';
    deps.progress(`job ${job.id}: merge_first ADMITTED in ${seconds}s (no gate decided it; proof chain of ${entry.checked} commit(s); lints ${lints.ran ? `${lints.seconds}s` : 'none'}${tests ? `; tests ${tests.verdict} ${tests.seconds}s` : ''}${landFirstNote})`);
  }
  landingWindow.bumpWindow(ctx.root, 'PASS', config.batch.max);
  if (entries.length > 1) {
    deps.progress(`train ${jobId}: ${settled.length} member(s) admitted on ONE lint pass over ${String(trainCommit).slice(0, 12)} (${lints.cached ? 'cache hit' : `${lints.seconds}s`}), ONE combination test pass and one CAS`);
  }
  await deps.afterTrainLanded(ctx, settled);
  return { settled, rest, requeued: [] };
}

// The failure half: the merged tree carries a NEW lint identity, so the train is split at the member
// that introduced it. `culprit.findCulprit` names that member by probing the cumulative prefixes (its
// own module, its own bounds, its own `unrunnable`/`budget` refusals), the culprit is EJECTED with the
// identity and the rerun command today's eject text carries, the members BEFORE it land as their own
// train (their tree is the prefix the scan just found green, and the scan cached it), and the members
// after it go back on the queue.
async function ejectCulprit({ ctx, config, deps, workdir, jobId, token, signal, base, builtTrain, inTrain, lints, fresh, baseRed, seconds, rest, reason = 'lint_new', tests = null }) {
  // A ONE-member train needs no search: its merged tree is the member's own, so the identity is that
  // member's by construction (this is the case that shipped first, and `findCulprit` refuses `list.length < 2`
  // for exactly the reason that there is nothing to search).
  const scan = inTrain.length === 1 ? null : await culprit.findCulprit({
    workdir,
    base,
    members: inTrain.map((entry) => ({ id: entry.job.id, tip: entry.job.tip })),
    identities: fresh,
    signal,
    root: ctx.root,
    jobId,
    config,
    cache: lints.digest ? { root: ctx.root, digest: lints.digest } : null,
  });
  const index = scan === null ? 0 : (scan.reason === 'found' ? scan.index : null);
  if (index === null || index < 0 || index >= inTrain.length) {
    // No member can be named (an `unrunnable`/`budget` refusal, or a failure no prefix reproduces), so
    // nothing is blamed on that evidence: the draw is handed back to be admitted ONE MEMBER AT A TIME
    // (`retry`), which is the original path — and the only one that can attribute a failure to a member
    // when the search itself cannot.
    deps.progress(`train ${jobId}: prefix scan ${scan.reason} over ${scan.runs} probe(s) — ${inTrain.length} member(s) admit one at a time`);
    return { settled: [], rest, requeued: [], retry: true };
  }
  const victim = inTrain[index];
  const before = inTrain.slice(0, index);
  const after = inTrain.slice(index + 1);
  const identity = scan ? (scan.identity || fresh[0]) : fresh[0];
  deps.progress(`train ${jobId}: merge-first EJECTED — ${victim.job.id} introduced ${identity.key} (${fresh.length} new identit(ies), ${baseRed.length} base-red ignored, prefix ${index + 1}/${inTrain.length}${scan ? ` in ${scan.runs} probe(s)` : ''}); ${before.length} member(s) before it land, ${after.length} requeued`);
  const record = eject(ctx, victim.job, identity, lints, seconds);
  require('./admission-facts').recordAdmission(ctx.root, victim.job, {
    status: 'ejected',
    reason,
    identities: fresh,
    facts: { base, tree: builtTrain.tree, train: builtTrain.train, proof: victim.proof },
    lints,
    tests,
    seconds: scan ? scan.seconds : seconds,
  });
  recordAdmitted(victim.job.id);
  const requeued = requeueMembers(ctx, after.map((entry) => entry.job), { batchId: jobId, reason: 'culprit_ejected' });
  const settled = [record];
  const prefixRest = [];
  const prefixRequeued = [];
  let prefixParked = [];
  if (before.length) {
    // `scan: false`: a prefix that still shows a new identity is not split again — it goes to the
    // gate-first path, so this recursion can only ever be one level deep.
    const prefix = await admitTrain({
      ctx, members: before.map((entry) => entry.job), token, workdir, config, signal, deps, scan: false,
    });
    settled.push(...prefix.settled);
    prefixRest.push(...prefix.rest);
    prefixRequeued.push(...(prefix.requeued || []));
    prefixParked = [...(prefix.parked || [])];
  }
  // `parked` rides through: a prefix member the inner call only parked is still parked here.
  return { settled, rest: [...rest, ...prefixRest], requeued: [...requeued, ...prefixRequeued], parked: prefixParked };
}

/**
 * Admit this draw as ONE train. Every member that is provable (a clean merge onto the target as it
 * is now + a proof chain for its tip) goes into a single train, in queue order; that train's merged tree
 * is linted ONCE (through the cache) and, on PASS or base-red only, lands with ONE CAS. With `scan`
 * off, a new lint identity sends the members to the gate-first path instead of being attributed.
 *
 * The lint pass is ONE check of the merged tree, so the SAME landing gate runs on the
 * train commit through `mergedTreeTests` (cache on) before anything lands. PASS → the landing below,
 * unchanged; FAIL with a test identity → `ejectCulprit`, the rest re-enter admission; INCONCLUSIVE
 * (a stop, a timeout, host/infra, a gate that could not start) → every member takes the gate-first path.
 * `LAND_MERGE_FIRST_TESTS=0` restores the lint-only admission, byte for byte.
 *
 * The train's OWN refresh pass runs before any of that, and what it decides the train
 * IS — a pass that changed an owned path replaces the merged commit with the refreshed one, which is what
 * gets linted and landed (its paths ride on the ADMITTED row as `refreshPaths`); a pass that FAILED sends
 * every member to the gate-first path, which refreshes and gates for real. The pass's own module states
 * the rule (`merge-first-refresh.js`).
 *
 * @returns {{settled: object[], rest: object[], requeued: string[]}} `settled` are the jobs this call
 *          made terminal, `rest` the members left `in_progress` for the caller's gate-first path, and
 *          `requeued` the ids this call put back on the queue.
 */
async function admitTrain({ ctx, members, token, workdir, config, signal, deps, scan = true }) {
  const started = Date.now();
  const trainsRoot = train.trainsRoot(workdir, ctx.common).dir;
  const drawn = [];
  const rest = [];
  // A member this call did NOT judge — its state was not `in_progress`, or the fast path
  // already covers it — is PARKED, never sent to the gate-first path as a sibling's casualty. It carries
  // no verdict of its own, so `admitMembers` re-draws it ALONE (one-at-a-time) instead of dumping it into
  // this draw's gate-first train, where the land-first singleton fallback would requeue it behind its
  // sibling and it would lose its turn. `done` stamps every return with the parked ids.
  const parked = [];
  // A member whose OWN admission found a merge conflict against the TARGET is HELD in this
  // tick (the gate-first skip path's own hold) — never `rest`, so `tick`'s verifier-owed refusal cannot
  // requeue it without a gate ever running. `held` counts as handled so `admitMembers` never re-draws it.
  const held = [];
  const done = (outcome) => ({ ...outcome, parked: [...parked, ...(outcome.parked || [])], held: [...held, ...(outcome.held || [])] });
  const toGateFirst = (member, reason, facts) => {
    rest.push(member);
    require('./admission-facts').recordAdmission(ctx.root, member, {
      status: 'not_admitted',
      reason,
      missing: facts && facts.missingOids,
      refreshPaths: facts && facts.refreshPaths,
      tests: facts && facts.tests,
    });
    deps.progress(`job ${member.id}: merge-first not admitted (${reason}) — gate-first`);
  };
  // The per-member screen. Each member is judged on ITS OWN facts; the verdict decides only that
  // member's fate (drawn, parked, held, or gate-first), never a sibling's. Held out of `admitTrain`'s
  // own body so the function-size lint measures the admission's lines, not this loop's.
  const screen = (member) => {
    const fresh = queue.readJob(ctx.root, member.id);
    // A member another writer settled, or one carrying a stop request, is not admitted here: the train
    // boundary (`runBatchOnce`/`runJobInner` → `dropStoppedMembers`) honours it exactly as before.
    // Nothing this module does may land a canceled job.
    if (!fresh || fresh.state !== 'in_progress' || fresh.stopRequest) {
      rest.push(member);
      parked.push(member.id);
      return;
    }
    // A member whose admission lint was inconclusive INCONCLUSIVE_LIMIT times is gated instead: the gate
    // judges it, so it neither loops through admission nor starves the jobs behind it.
    if (inconclusiveExhausted(fresh) && !landFirst.landFirstEnabled()) {
      toGateFirst(member, `lint inconclusive ${lintInconclusiveCount(fresh)}x`);
      return;
    }
    // A member the EXISTING fast path already covers — its merged tree carries a cached PASS, or its
    // train is the tip and the proof chain holds — is not admitted here. That path is at least as
    // cheap (one lookup, no lint pass) and it is what today's job records, gate modes and metrics
    // already describe; admission is for the members that would otherwise need a full gate.
    if (typeof deps.fastPathApplies === 'function' && deps.fastPathApplies(ctx, workdir, config, fresh)) {
      rest.push(member);
      parked.push(member.id);
      return;
    }
    // (a)+(b), unchanged and per member: a clean merge onto the target AS IT IS NOW, and a proof chain
    // for the member's tip from its own commit gate.
    const facts = require('./admission-facts').admissionFacts({ workdir, root: ctx.root, job: fresh, config });
    if (!facts.ok) {
      // `admissionFacts` merges the member onto the TARGET alone, so `reason === 'conflict'`
      // is the member's OWN target conflict (never a sibling's or the chain's). Hold it in this tick,
      // exactly as the gate-first skip path does, instead of handing it to `rest` where `tick`'s
      // verifier-owed refusal requeues it before any gate runs.
      if (facts.reason === 'conflict' && admissionDraw.holdTargetConflict({ ctx, member, paths: facts.paths, workdir, config, deps })) {
        held.push(member.id);
        return;
      }
      toGateFirst(member, facts.reason, facts);
      return;
    }
    drawn.push({
      job: fresh, base: facts.base, tree: facts.tree, train: facts.train, checked: facts.checked, proof: facts.proof, proven: facts.proven,
    });
  };
  for (const member of members) screen(member);
  if (!drawn.length) return done({ settled: [], rest, requeued: [] });
  // (a) once, for the whole draw: the members merge onto the target tip in queue order (the chain).
  const base = drawn[0].base;
  // The train the admission is made from. The refresh pass below may REPLACE it (a refreshed train is a
  // commit object, not a worktree), and everything after that point — the lint pass, the landing CAS, the
  // rows — must use the one that was actually linted and landed.
  let builtTrain = train.buildBatchTrain(workdir, config.target, drawn.map((entry) => entry.job));
  const inTrain = drawn.filter((entry) => builtTrain.members.some((member) => member.id === entry.job.id));
  const skippedAdmissible = drawn.filter((entry) => !inTrain.includes(entry));
  // A member the BATCHED build could not take is clean onto the target on its OWN — the
  // facts above said so — so a sibling's conflict inside this one train is NOT its verdict. Hand the draw
  // back to be admitted ONE MEMBER AT A TIME (`retry`) instead of attributing the sibling's conflict to
  // it. A one-member draw can never reach here (its own merge is the train build), so this cannot loop.
  if (scan && skippedAdmissible.length) {
    deps.progress(`train build took ${inTrain.length}/${drawn.length} member(s); ${skippedAdmissible.length} admit one at a time`);
    return done({ settled: [], rest, requeued: [], retry: true });
  }
  for (const entry of skippedAdmissible) toGateFirst(entry.job, 'conflict');
  if (builtTrain.kind !== 'train' || !inTrain.length || builtTrain.base !== base) {
    for (const entry of inTrain) toGateFirst(entry.job, builtTrain.kind === 'train' ? 'train_unavailable' : builtTrain.kind);
    return done({ settled: [], rest, requeued: [] });
  }
  // The name the admission's worktrees, logs and rows are keyed by: the member's own when the train
  // IS one member (`land-admit-<jobId>`, unchanged), and the train's when it carries several.
  const jobId = inTrain.length === 1 ? inTrain[0].job.id : `train-${inTrain[0].job.id}`;
  // On the ADMISSION path (incident): the `.ctm.json#landing.refresh[]` pass, in the
  // train worktree, BEFORE any decision to land — the same pass the gated path runs (its own module,
  // `merge-first-refresh.js`). A pass that FAILED is not merge-first material at all (`refresh_failed`):
  // nothing about a train with a red generator is proven, so every member goes to the gate-first path,
  // which refreshes and gates for real. A pass that CHANGED an owned path SUPERSEDES the merged tree
  // (the decision this module states in the comment above `admitTrain`): the same pass the gate would run
  // has already run, so the admission continues on the train it made and the stale tree never lands.
  // Each member's OWN commit in the train's chain (`builtTrain.members[i]` ↔ `chain[i]`), so
  // the landed record names the commit that member produced and the post-merge scan can blame it. Taken
  // BEFORE the refresh pass: a refreshed train carries no chain, but its commit has the merge-tree train
  // as a parent, so every chain commit still lands.
  const landedCommits = new Map(builtTrain.members.map((member, index) => [member.id, builtTrain.chain[index]]));
  const refresh = await mergeFirstRefresh.refreshAdmission({
    workdir,
    config,
    trainsRoot,
    jobId,
    job: mergeFirstRefresh.trainJob(jobId, builtTrain, inTrain),
    built: builtTrain,
    log: path.join(queue.ensureLogsDir(ctx.root), `${jobId}.log`),
    signal,
  });
  if (!refresh.ok) {
    deps.progress(`train ${jobId}: merge-first not admitted (${refresh.reason}) — ${inTrain.length} member(s) gate-first`);
    for (const entry of inTrain) toGateFirst(entry.job, refresh.reason);
    return done({ settled: [], rest, requeued: [] });
  }
  // The refreshed train, when the pass remade one. It is a COMMIT — the probe worktree is already gone —
  // so every step below works from the commit: the lint pass through its own worktree, the landing CAS by
  // id. `refreshPaths` is what the pass changed, and it rides on every ADMITTED row.
  builtTrain = refresh.built;
  const refreshPaths = refresh.refreshPaths || null;
  if (refreshPaths) {
    deps.progress(`train ${jobId}: refresh regenerated ${refreshPaths.join(', ')} — admitting on the refreshed train ${String(builtTrain.train).slice(0, 12)}`);
  }
  { const smoke = await refuseIfUnloadable({ ctx, deps, workdir, entries: inTrain, jobId, base, tree: builtTrain.tree, trainCommit: builtTrain.train, lints: null, rest, requeueMembers, recordAdmission: require('./admission-facts').recordAdmission }); if (smoke) return done(smoke); } // ("smoke before lint"): the module-load smoke runs BEFORE the lint pass, so a train whose changed modules cannot load refuses in seconds and skips the ~22 min lint; the job's verdict carries the SMOKE's refusal, never a lint refusal
  { const dry = await require('./admission-dry-run').gate({ ctx, deps, config, workdir, base, builtTrain, inTrain, rest, trainsRoot, jobId, signal }); if (dry) return done(dry); } // (incident): a train that changes the LANDING CODE is probed with its own CLI before it lands — see lib/landing/admission-dry-run.js (its own module: this file is at its 1500-line cap); `LAND_ADMISSION_DRY_RUN=0` is the switch
  { const priv = await require('./admission-privacy').gate({ ctx, deps, config, workdir, base, builtTrain, inTrain, rest, jobId, signal }); if (priv) return done(priv); } // The train's OWN diff is scanned by the SAME engine/checks/policy the post-merge verifier's privacy phase uses, before any CAS, so an unlisted binary is refused at ADMISSION (lib/landing/admission-privacy.js); `LAND_ADMISSION_PRIVACY=0` is the switch
  { const guard = await require('./admission-external-guard').gate({ ctx, deps, config, workdir, base, builtTrain, inTrain, rest, jobId, signal }); if (guard) return done(guard); } // Each member's OWN commits are judged by the externally configured guard (git config memda.externalGuard) before any CAS, so a train it refuses is stopped at ADMISSION (lib/landing/admission-external-guard.js); `LAND_ADMISSION_EXTERNAL_GUARD=0` is the switch
  // ONE lint pass over the train's merged tree, through the cache.
  // land-first SKIPS that pass (3 minutes of the admission, p50 175 s) unless `LAND_FIRST_LINT=1`.
  // The result is the very object `mergedTreeLints` returns for a tree with no chain, so
  // `classifyLintFailures`, the eject path and `recordAdmission` all read "no failures" with no special
  // case — a lint failure is then a VERIFIER identity like any other (`settleCulprit`/`findCulprit`).
  // A ledger-only QUARANTINE train (every member a quarantine, every changed path a quarantine.json, already validated by the builder) skips the admission lint as land-first does; the verifier still runs post-merge.
  const fastAdmit = quarantineFastAdmit.ledgerOnlyQuarantineTrain({ workdir, base, train: builtTrain.train, inTrain });
  if (fastAdmit.skip) deps.progress(`train ${jobId}: ${fastAdmit.reason} — skipping the admission lint`);
  const lints = landFirst.admissionLintsEnabled() && !fastAdmit.skip
    ? await mergedTreeLints({ workdir, config, root: ctx.root, jobId, commit: builtTrain.train, trainsRoot, signal })
    : noLints(await lintChain(workdir));
  const baseCheck = lints.failures.length
    ? await classifyLintFailures({ workdir, config, root: ctx.root, jobId, base, failures: lints.failures, signal, digest: lints.digest })
    : null;
  const fresh = baseCheck ? baseCheck.fresh : [];
  const baseRed = baseCheck ? baseCheck.baseRed : [];
  const inconclusive = [...lints.inconclusive, ...(baseCheck ? baseCheck.inconclusive : [])];
  const inTrainJobs = inTrain.map((entry) => entry.job);
  const seconds = Number(((Date.now() - started) / 1000).toFixed(3));

  if (fresh.length && scan) {
    return done(await ejectCulprit({
      ctx, config, deps, workdir, jobId, token, signal, base, builtTrain, inTrain, lints, fresh, baseRed, seconds, rest,
    }));
  }
  if (fresh.length) return done({ settled: [], rest: [...rest, ...inTrainJobs], requeued: [] });
  // Land-first: a lint that did not finish judged nobody, and land-first tests after landing,
  // so the train LANDS (the verifier covers it); only a definite NEW lint identity above blocks a member.
  if (inconclusive.length && landFirst.landFirstEnabled()) deps.progress(`train ${jobId}: land-first: ${inconclusive.join(', ')} did not finish — landing; the verifier covers it`);
  if (inconclusive.length && !landFirst.landFirstEnabled()) {
    // A lint that did not finish judged nobody. A slow host is not a code failure, so the
    // members go back on the queue — never EJECTED — and are re-admitted next iteration.
    const requeued = requeueMembers(ctx, inTrainJobs, { batchId: jobId, reason: 'lint_inconclusive' });
    // The count bounds the retries (INCONCLUSIVE_LIMIT): proven-first draws provable jobs ahead of every
    // unproven one, so an unbounded requeue on a host whose lint never finishes would starve the queue.
    for (const id of requeued) queue.updateJob(ctx.root, id, { lintInconclusive: lintInconclusiveCount(queue.readJob(ctx.root, id)) + 1 });
    deps.progress(`train ${jobId}: merge-first inconclusive — ${inconclusive.join(', ')} did not finish; ${requeued.length} member(s) requeued, none ejected`);
    return done({ settled: [], rest, requeued });
  }
  if (baseRed.length) {
    deps.progress(`train ${jobId}: merge-first: ${baseRed.length} lint failure(s) reproduce on base — main's debt, not this train's`);
  }
  // The COMBINATION is TESTED before it is admitted. The lint pass above is ONE check
  // of the merged tree, and a lint-clean combination is not a green one — reds can still reach main this
  // way. The same gate the gate-first path runs (`config.gates`, through `gate.runGate`) is
  // executed here, on the train commit, with the test cache ON, so only tests whose inputs changed run.
  const tests = testsEnabled() && combinationToTest(builtTrain, inTrain)
    ? await mergedTreeTests({ workdir, config, root: ctx.root, jobId, commit: builtTrain.train, trainsRoot, signal, token, built: builtTrain, deps })
    : { ran: false, verdict: null, failures: [], seconds: null, logPath: null, cached: null, executed: null, reason: null };
  const testsSummary = testsRow(tests);
  if (tests.verdict === 'FAIL') {
    deps.progress(`train ${jobId}: admission tests FAILED on ${String(builtTrain.train).slice(0, 12)} (${tests.failures.length} test identit(ies) in ${tests.seconds}s)`);
    // A member can only be blamed when the search can name one. With no identity (the run named no
    // test file) or with the search switched off (`scan: false`, a prefix re-admission), every member
    // takes the gate-first path — nothing lands on this run's results.
    if (scan && tests.failures.length) {
      // The eject's evidence log is the run that decided: the test pass's own log, not the lint pass's.
      return done(await ejectCulprit({
        ctx, config, deps, workdir, jobId, token, signal, base, builtTrain, inTrain,
        lints: { ...lints, logPath: tests.logPath || lints.logPath },
        fresh: tests.failures, baseRed, seconds, rest, reason: 'tests_new', tests: testsSummary,
      }));
    }
    for (const entry of inTrain) toGateFirst(entry.job, 'tests_failed', { tests: testsSummary });
    return done({ settled: [], rest, requeued: [] });
  }
  if (tests.verdict === 'INCONCLUSIVE') {
    // A run that did not finish judged nobody — a timeout, a stop, a host/infra exit or a gate
    // that could not be started. Nothing is blamed and nothing lands: every member is gated for real by
    // the path that owns unproven work, which is what a combination nobody measured deserves.
    deps.progress(`train ${jobId}: admission tests INCONCLUSIVE (${tests.reason}) — ${inTrain.length} member(s) gate-first`);
    for (const entry of inTrain) toGateFirst(entry.job, 'tests_inconclusive', { tests: testsSummary });
    return done({ settled: [], rest, requeued: [] });
  }
  if (tests.ran) deps.progress(`train ${jobId}: admission tests PASS in ${tests.seconds}s (${tests.cached === null ? 'cache counts unavailable' : `cached ${tests.cached}, executed ${tests.executed}`})`);
  return done(await landTrainMembers({
    ctx, config, deps, workdir, token, jobId, base, trainCommit: builtTrain.train, tree: builtTrain.tree, entries: inTrain, lints, seconds, rest, landedCommits, refreshPaths, tests: testsSummary, smokeChecked: true,
  }));
}

// The draw loop (`admitMembers`) lives in `./admission-draw.js`: this file is on its 1500-line cap, and
// the loop's own fallback (a member is handed to the gate-first path only when ITS OWN admission
// said so — never as a sibling's casualty) needed the room. The export below keeps the seam unchanged.
// The drawn members are still admitted in queue order: with `LAND_ADMIT_BATCH` on (the source default)
// ONE train carries every provable member and is linted once; with it off, one member at a time, exactly
// as it shipped before.

// --- the verifier ----------------------------------------------------------------------------

// ONE run in flight in this process — the runner holds the lease, so a flag is the whole coordination.
// `attempted` bounds it to one run per RANGE per process (a FAIL leaves the fence where it was, so
// without it the next loop iteration would start the same run forever); an INCONCLUSIVE run is removed
// again, up to the counted bound in `verifier-unmeasured.js`.
// `run` is the in-flight run's descriptor `{target, tip, base, abort}` — created by `runVerifier` (the
// AbortController the gate honours on a real stop is `run.abort`; the only caller that used
// to abort it is gone), `null` until the gate is actually reached.
const verifier = { running: false, promise: null, admitted: [], attempted: new Set(), last: null, tip: null, run: null };

// The per-process admitted list is `{id, commit}` records (incident): `commit` is the commit
// that put the job ON the target (the train/chain commit), so the verifier can tell a job admitted BEFORE its
// run started (contained in the verified tip) from one admitted WHILE it was in flight (lands after it).
function recordAdmitted(jobId, commit = null) {
  if (jobId && !verifier.admitted.some((entry) => entry.id === jobId)) verifier.admitted.push({ id: jobId, commit: commit || null });
  return verifier.admitted.length;
}

// Partition the run's admitted jobs against the tip it verified: the contained ones are reported on THIS
// run's rows, the rest stay pending for the next run (its tip contains them), and a job with no known commit
// is attributed + flagged — never silently dropped. See ./fence-advance `partitionAdmitted`.
function reconcileAdmitted(workdir, tip) {
  const { admitted, unverified, pending } = partitionAdmitted(verifier.admitted, workdir, tip);
  verifier.admitted = pending;
  return { admitted, unverified };
}

function verifierState() {
  return {
    running: verifier.running,
    admitted: verifier.admitted.map((entry) => entry.id),
    attempted: [...verifier.attempted],
    last: verifier.last,
  };
}

// Test seam: the state is per PROCESS (the landing tests spawn `bin/land.js` children, so it is already
// isolated) and touches NO on-disk state — the cross-process claim lives under the landing dir, and a
// test that wants it gone uses a temp landing dir of its own (or `verifierClaim.release`).
function verifierReset() {
  verifier.running = false;
  verifier.promise = null;
  verifier.admitted = [];
  verifier.attempted = new Set();
  verifier.last = null;
  verifier.tip = null;
  verifier.run = null;
}

// The tip a verifier run is IN FLIGHT for, or `null` when none is. The
// runner reads this before it gives its lease up: a run in flight is still the runner's own work, so the
// lease must stay — otherwise `land status` reports `runner: none` while this process waits on its gate,
// and the next `land submit` starts a SECOND runner whose empty per-process state runs the same dir and
// log again (observed live: three overlapping runs, one rebuilt underneath).
function verifierInFlight() {
  return verifier.running ? verifier.tip : null;
}

// The whole "the queue is empty — is this runner done?" decision in ONE call, so the frozen drain loop
// (`bin/land.js`) gains a line rather than a block, and so the reasons a runner stays alive are
// stated together: `'dirty'` — a landed job is held on a human's checkout; `'verifier'` — a
// verifier run is in flight for `tip`, in THIS process or in another live one (handoff fix,
// below). `null` means nothing is left to wait for.
function idleWait(root) {
  const tip = verifierInFlight();
  if (tip) return { kind: 'verifier', tip };
  // Handoff fix: a run in flight in ANOTHER live process is the same "not done". The
  // successor runner keeps its lease and polls, and the moment that claim clears it verifies the
  // newest tip itself — never a second gate for the tip already gating.
  const foreign = verifierClaim.foreignLive(root);
  if (foreign) return { kind: 'verifier', tip: foreign.tip };
  return queue.hasTargetDirtyHold(root) ? { kind: 'dirty' } : null;
}

// "It runs when the target tip != refs/landing/validated/<target> and no verifier run is in flight."
// Returns the due facts, or null. Never throws for an unreadable target: a runner pointed at a bare
// directory has nothing to verify.
//
// Two further conditions decide WHEN that single run is due, and both are read from state that already
// exists — no journal, no counter of our own:
//   * the tip is UNGATED: a tree the gate already PASSed carries `verdicts/<tree>.json`, so a landing
//     the gate-first path decided is never gated a second time by the verifier. This is what keeps
//     merge-first from doubling the gate cost of a repository that never took it — and it is also the
//     honest "is anything unverified about this tip" test, so a fence a previous runner left behind is
//     still caught up;
//   * there is something to catch up on: this runner admitted a tip, or a fence already exists (only an
//     admission's verifier ever creates one). A runner that starts on a repository nothing has landed in
//     does not pay for a full gate out of the gate.
//
// The facts AND the reason they are absent, in ONE place, so the drain loop
// (`verifierNeeded`) and the operator's verb (`land verify`, which must NAME why it will not run) can
// never disagree. Deliberately does not consult `verifier.attempted`: that per-process bound is the
// drain loop's, and the verb must run again on a repeat invocation (no self-throttle).
// `configOverride` lets the verb name a `--target` other than the committed policy's.
function verifierDue(ctx, configOverride = null) {
  if (verifier.running) return { reason: 'verifier_running' };
  // Land-first: ONE gate per machine — nothing is due while this process's gate-first train gate is in flight.
  // A gate-first train gate defers only while deferring is honest (fence red / gate starved ⇒ owed).
  const gateBusy = landFirst.landFirstEnabled() && trainAsync.gateBusy(ctx && ctx.root);
  const gateOverride = gateBusy ? trainAsync.verifierGateOverride(ctx) : null;
  if (gateBusy && !gateOverride) return { reason: 'gate_busy' };
  // Handoff fix: a successor runner shares neither `verifier` nor the lease with the runner
  // that spawned it, so the on-disk claim an in-flight run holds keeps two processes off one tip: while
  // another LIVE process holds it nothing is due HERE (the drain loop keeps its lease — `idleWait`).
  const foreign = ctx && ctx.root ? verifierClaim.foreignLive(ctx.root) : null;
  if (foreign) return { reason: 'foreign_verifier', tip: foreign.tip, holder: foreign };
  let config = configOverride;
  if (!config) {
    try {
      config = loadTargetLandingConfig(ctx.cwd);
    } catch (error) {
      /* REPORT: unreadable policy — the job path surfaces the same error with its own failure code */
      return { reason: 'no_config' };
    }
  }
  const tip = revParseOrNull(ctx.cwd, train.targetRef(config.target));
  if (!tip) return { reason: 'no_target', config };
  const validated = revParseOrNull(ctx.cwd, validatedRef(config.target));
  if (validated === tip) return { reason: 'already_validated', config, tip, validated };
  // Nothing to catch up on: no fence exists and nothing was admitted (creating one is `bootstrapFence`).
  if (!verifier.admitted.length && validated === null) return { reason: 'no_validated_base', config, tip, validated };
  // The same two stores `gatedTree` reads. A cached PASS needs no run — but it IS validated.
  const tipTree = revParse(ctx.cwd, `${tip}^{tree}`);
  const hash = gatesHash(config.gates);
  const cachedPass = gate.readCachedVerdict(ctx.root, tipTree, hash) || proof.readTreeProof(ctx.root, { tree: tipTree, gatesHash: hash });
  return {
    due: {
      config,
      target: config.target,
      tip,
      validated,
      base: validated && isAncestor(ctx.cwd, validated, tip) ? validated : null,
      ...(cachedPass ? { cachedPass } : {}),
      ...(gateOverride ? { gateOverride } : {}), // Carried on the facts so `verifierTick` can surface it
    },
    ...(gateOverride ? { gateOverride } : {}),
  };
}

function verifierNeeded(ctx) {
  const { due } = verifierDue(ctx);
  // The drain loop's own per-process bound — one run per tip per PROCESS. It bounds the loop
  // (a FAIL leaves V where it was, so without it the next iteration would start the same run forever);
  // the operator's `land verify` deliberately bypasses it.
  if (due && verifier.attempted.has(`${due.base}..${due.tip}`)) return null; // Per RANGE, so a PASS that moves V re-arms
  return due || null;
}

// The operator's bounded unstick — run the verifier for `due.tip` EXACTLY
// once, in THIS process, through the ordinary run path (`runVerifier` → gate → `noteFenceObservation`),
// bypassing `verifier.attempted` (a repeat invocation must run again) while `verifier.running` is held
// so a concurrent in-process tick is refused. Cross-process exclusion: `verify-cli` claims the runner
// LEASE, and — since a handed-off runner may still be verifying WITHOUT the lease — this takes the
// verifier CLAIM too, refusing `{ refused: 'foreign_verifier' }` (no run) while another live process
// holds it, and releasing it however the run ends. `deps` carries no publish of its own.
async function verifyOnce(ctx, token, due, deps = {}) {
  if (!verifierClaim.acquire(ctx.root, { tip: due.tip })) {
    return { refused: 'foreign_verifier', tip: due.tip, holder: verifierClaim.foreignLive(ctx.root) };
  }
  due = await chainedPlanBase.chainNarrow(ctx, due); // The chained plan base first (it skips the milestone when it applies), under the claim (one probe worktree per root)
  verifier.running = true;
  verifier.tip = due.tip;
  verifier.run = null; // No run descriptor until `runVerifier` reaches its gate
  try {
    return await (due.cachedPass ? acceptCachedPass(ctx, due, deps) : runVerifier(ctx, token, due, deps));
  } finally {
    verifier.running = false;
    verifier.tip = null;
    verifier.run = null;
    await verifierClaim.release(ctx.root);
  }
}

// The cached-PASS half of a tick: the fence advances onto a tip whose tree a gate already PASSed, and
// the origin half publishes it — exactly the PASS branch of `runVerifier`, with no gate run.
async function acceptCachedPass(ctx, due, deps = {}) {
  const { advanced, advancedAt } = advanceValidated(ctx.cwd, due);
  const { admitted, unverified } = reconcileAdmitted(ctx.cwd, due.tip);
  queue.recordVerifyMetric(ctx.root, {
    target: due.target, tip: due.tip, verdict: 'PASS', seconds: 0, base: due.base, admitted,
    ...(unverified.length ? { admittedUnverified: unverified } : {}), // jobs with no known commit are attributed + flagged, never dropped
    previous: due.validated, advanced, fence: 'advance_cached', ...(due.gateOverride ? { gateOverride: due.gateOverride } : {}), // The override that let a due verifier past an in-flight gate-first train gate
  });
  observeFence(ctx.root, ctx.cwd, due.target, { tip: due.tip, verdict: 'PASS', identities: [], advanced, validatedClean: true, advancedAt, decision: 'advance_cached', decidedBy: verifierJobId(due.target, due.tip) }); // reads the live V before writing; names the deciding job
  await afterValidated(ctx, due, deps);
  return { verdict: 'PASS', tip: due.tip, seconds: 0, base: due.base, admitted, advanced, cached: true };
}

// One tick: start the run if one is due, and report the tip it started on. NOT awaited by the caller —
// that is the concurrency — and `verifierSettled` is what the loop awaits before it stops.
function verifierTick(ctx, token, deps = {}) {
  // The depth sample is taken FIRST, so it lands on every drain-loop beat — including the
  // beats where no verify is due, which is exactly when a queue grows. Never throws (see above).
  sampleQueueDepth(ctx && ctx.root);
  // A quarantine-add landing on main
  // WHILE a verify is in flight no longer stops that run — the decision reads main's head ledger at decision time,
  // so the run's own verdict still counts. The streamed-red tick therefore runs for EVERY live run.
  if (verifier.running && verifier.run && verifier.run.logFile) (deps.streamRed || streamRed).tick(verifier.run, { root: ctx.root, repoRoot: ctx.cwd }); // a live run scans its log and mints a red as its phase finishes (not awaited). `repoRoot` (ctx.cwd) is the VERIFIED checkout, so a streamed unit's path is spelled against it, never this code's own tree (landing-verifier defect)
  const due = verifierNeeded(ctx);
  if (!due) return null;
  // The override lands in the loop's own progress stream (the `idle.line` twin) — this run got the machine past an in-flight gate-first train gate because the fence is red or that gate starved it.
  if (due.gateOverride && typeof deps.progress === 'function') deps.progress(`verifier override: ${due.gateOverride} — an in-flight gate-first train gate is no longer deferring the verifier`);
  if (verifyQuarantine.holdForQuarantine(ctx, due)) return null; // This FAIL's own auto-quarantine is still queued/in_progress — the next tick verifies the tip that contains it
  // Handoff fix: the claim is taken BEFORE the run starts (both branches below — a cached
  // PASS is a run too, the fence advance the successor must not duplicate) and released where it settles;
  // a foreign claim that appeared between the read above and here wins the race: no run, next tick re-reads.
  if (ctx && ctx.root && !verifierClaim.acquire(ctx.root, { tip: due.tip })) return null;
  verifier.running = true;
  verifier.tip = due.tip;
  verifier.run = null; // No run descriptor until `runVerifier` reaches its gate (a cached PASS never does)
  verifier.attempted.add(`${due.base}..${due.tip}`);
  verifier.promise = chainedPlanBase.chainNarrow(ctx, due).then((n) => { verifier.tip = n.tip; return n.cachedPass ? acceptCachedPass(ctx, n, deps) : runVerifier(ctx, token, n, deps); }) // The chained plan base, then the milestone where the run starts
    .catch((error) => {
      /* REPORT: the verifier is evidence about main, never a verdict about a job — a throw is
         recorded, and the tip is not re-run in this process (it is already in `attempted`) */
      verifier.last = { verdict: 'ERROR', tip: due.tip, error: error.code || error.message };
      return verifier.last;
    })
    .then(async (result) => {
      verifier.promise = null;
      const finishedRun = verifier.run; verifier.run = null; // the run is over — a stale descriptor must never be read by a later tick (captured first for stream-red's finishRun below)
      verifier.last = result; if (result && (result.verdict === 'PASS' || result.verdict === 'FAIL')) { const vj = (finishedRun && finishedRun.jobId) || verifierJobId(due.target, result.tip); await streamRed.auditCoverage({ root: ctx.root, repoRoot: ctx.cwd, verifyJobId: vj, tip: result.tip, logFile: finishedRun && finishedRun.logFile, startOffset: finishedRun && finishedRun.startOffset, flaky: result.flaky || null }); await streamRed.finishRun({ root: ctx.root, verifyJobId: vj }); await streamRed.settleRequests({ root: ctx.root, repoRoot: ctx.cwd, verifyJobId: vj, verdict: result.verdict, tip: result.tip, logFile: finishedRun && finishedRun.logFile, startOffset: finishedRun && finishedRun.startOffset }); } // the coverage audit runs FIRST (a red nothing covered gets a backstop request; a file the run's own tip rerun proved flaky is never one), then a settled run closes the provisional requests no settle confirmed (an INCONCLUSIVE/ERROR/preempted run keeps them open)
      // An INCONCLUSIVE run must not skip its range for the rest of the process — one
      // progress line either way, bounded by `INCONCLUSIVE_LIMIT` per range (see the module).
      if (verifierUnmeasured.isInconclusive(result)) verifierUnmeasured.settleInconclusive({ due, attempted: verifier.attempted, limit: INCONCLUSIVE_LIMIT, progress: deps.progress });
      // Handoff fix: the run is over in EVERY outcome (the `.catch` folded a throw into a
      // result), so the claim goes with it — awaited, and it never rejects, so this chain still settles.
      // Release the claim BEFORE clearing the in-flight state (`verifier.running`/`verifier.tip`), never after — the "verifier owed but nothing to wait for" window this closes is driven in full in tests/landing-runner-red-verifier-drain.test.js. Do NOT "fix" it by making `verifierOwed` ignore our own pid (that would let a draw start a gate-first train while our own verifier still gates).
      if (ctx && ctx.root) await verifierClaim.release(ctx.root);
      verifier.running = false;
      verifier.tip = null;
      return result;
    });
  return due.tip;
}

// The in-flight run, or null. The drain loop awaits this once there is nothing left to admit, so
// `refs/landing/validated/<target>` is the tip this runner actually admitted before the lease goes.
function verifierSettled() {
  return verifier.promise;
}

// The gate this runner asks for: the FULL configured landing gate, once, on the target's NEWEST tip —
// over the delta since the last verified tip ("new identities vs the last verified tip"), which
// on a fence that does not exist yet is the tip's own first parent. Intermediate tips are skipped
// because only the newest one is read.
// The run's identity is per (target, tip) — `verify-<target>-<tip12>`. Two runs can never
// share a dir (`train.trainDirFor`) or a log (`landing/logs/<id>.log`) again, not even across two
// runner processes; every reader that used to key on `verify-<target>` reads this same id.
function verifierJobId(target, tip) {
  return `verify-${target}-${String(tip).slice(0, 12)}`;
}

async function runVerifier(ctx, token, due, deps = {}) {
  const workdir = ctx.cwd;
  const started = Date.now();
  const base = due.base || revParse(workdir, `${due.tip}^`);
  const job = {
    id: verifierJobId(due.target, due.tip),
    tip: due.tip,
    branch: due.target,
    title: `verifier: ${due.target} at ${String(due.tip).slice(0, 12)}`,
    // The gate runs for the VERIFIER lane, not an author/batch train: it re-proves a RANGE of
    // already-landed commits, so a per-commit obligation the range cannot satisfy (the
    // ctm-render-edited spec budget) is deferred to the nightly render owner rather than
    // holding the fence (gate.js forwards this as LAND_JOB_KIND).
    kind: 'verifier',
  };
  const logFile = path.join(queue.ensureLogsDir(ctx.root), `${job.id}.log`);
  // How many bytes of this run's log already exist BEFORE the gate writes one of
  // its own. The per-tip id stopped two runs from sharing a log by accident, but a tip
  // re-verified in a later process — the same tip after a FAIL, a catch-up run, a restarted runner —
  // appends to the SAME file, so everything before this offset is an earlier run's evidence.
  const startOffset = await logSizeOrZero(logFile);
  const trainsRoot = train.trainsRoot(workdir, ctx.common).dir;
  // The probe's ref mover is INJECTED — this module owns `advanceValidated` and already requires the probe, so the probe never requires it back (`merge-first.js → verifier-hold-probe.js`, one way). It rides the SAME `deps` object the preflight writes `portStarved` onto, never a copy. `settleHold` is injected the same way — the probe settles the still-red FAIL it re-states through THIS module's `settleCulprit` (no cycle: the probe never requires it back).
  deps.advance = advanceValidated; deps.settleHold = settleCulprit;
  const held = await holdProbe.holdBeforeGate({ ctx, due, base, jobId: job.id, deps }); // hold / probe advance: no gate
  if (held) {
    // A `clear` probe inside the hold window already moved `validated` onto the tip
    // it probed — the run settles as an ADVANCE, and the origin half publishes the tip the fence accepted
    // exactly as the PASS branch does (no gate ran, so nothing else clears the admission).
    if (held.advanced) { reconcileAdmitted(workdir, due.tip); await afterValidated(ctx, due, deps); } // pending jobs survive (no row here reports them)
    return held; // the probe's verdict IS the run — no gate
  }
  // The strict changed-test window AND the chained plan base, from ONE metrics read (`chainNarrow` already resolved the pair for this `due`). `base` stays the fence everywhere else.
  const { strict, chain } = await chainedPlanBase.resolvePlanBases(ctx, due, base);
  // Read ONCE per run. The gate is handed it and this run's own verify row
  // records whether the fast path was the one actually taken — that is what lets `land stats` tell a
  // genuine early failure apart from a memo replay. The flag's default is untouched here.
  const failFast = verifierFailFast.wantsFailFast({ root: ctx.root, due });
  const retip = verifyQuarantine.retipOrNull(ctx, due, { attempted: verifier.attempted }); // A quarantine-add landed after this tip was chosen — abandon with no verdict
  if (retip) return retip;
  // The run's OWN AbortController, whose `signal` the gate already honours (`gate.js` stops the phase
  // loop with `reason:'gate_stopped'`, records NO verdict and still removes the train worktree). It rides
  // on `verifier.run` so the next `verifierTick` beat reaches it. The mid-run quarantine
  // preempt — the ONLY caller that used to abort it — is gone, so this now stops the run only on a real gate stop
  // (e.g. a shutdown).
  verifier.run = { target: due.target, tip: due.tip, base, abort: new AbortController(), jobId: job.id, logFile, startOffset }; // the descriptor carries what a mid-run scan needs (its own job id, its log, and the offset before this run)
  // An INCONCLUSIVE retry gets a FRESH dir (`…-retry<n>`); attempt 0 is today's path exactly. Held in ONE place — the gate runs there and the identity scoping applies its `testCodeFailure` locations to it.
  const gateDir = verifierUnmeasured.retryDir(train.trainDirFor(trainsRoot, job.id), verifierUnmeasured.attemptOf(due));
  const result = await gate.runGate({
    cwd: workdir,
    dir: gateDir,
    config: due.config,
    job,
    built: { kind: 'train', base, changedBase: strict.base, tree: revParse(workdir, `${due.tip}^{tree}`), train: due.tip, conflicts: [], ...chainedPlanBase.chainBuilt(chain, base) },
    token,
    root: ctx.root,
    logFile,
    sourceDir: workdir,
    trainId: job.id,
    memberIds: [], failFast, releaseFence: false, // The VERIFIER judges TESTS ONLY: it re-proves a range that already landed, so the release fence belongs to admission (`quarantine-release-admission.js`), never here. A refusal here could not undo the landing — it would only FAIL the verify with a non-test reason and freeze V, deadlocking every later release.
    signal: verifier.run.abort.signal, // the run's own abort signal; the mid-run quarantine preempt is gone, so nothing in this process aborts it now (a real gate stop does)
  });
  // A run stopped through that abort proved NOTHING, so it is routed out HERE — before ANY
  // verdict row, `never_block` settle, fence move or publish below. The mid-run quarantine
  // preempt that used to reach this is gone; it is now a real gate stop (e.g. a shutdown), and the module writes
  // no row for it — only clears the `attempted` key so the next tick re-derives `due`.
  const stopped = verifyQuarantine.stopOrNull(ctx, due, result, { attempted: verifier.attempted, started });
  if (stopped) return stopped;
  const seconds = Number(((Date.now() - started) / 1000).toFixed(3));
  // The admitted jobs are partitioned only where the old code CLEARED them (PASS/advance); a plain FAIL keeps the accumulated set, so the eventual PASS still reports it.
  // A COMPLETED run retires the main-red records it proved green, BEFORE
  // `settleCulprit` records this run's new reds. A held/no-gate run never reaches this line.
  const logSeen = result.logPath || logFile;
  await mainRedClose.closeMainRedAfterRun(ctx.root, { jobId: job.id, logPath: logSeen, fromByte: logSeen === logFile ? startOffset : 0, verdict: result.verdict });
  // A PASS advances the fence, to the commit that was GATED — never to "whatever the target is now",
  // which would certify a tip no gate ever saw.
  if (result.verdict === 'PASS') {
    const { advanced, advancedAt, casFrom } = advanceValidated(workdir, due);
    const { admitted, unverified } = reconcileAdmitted(workdir, due.tip); // the contained jobs are reported here; the in-flight ones stay pending for the next run
    queue.recordVerifyMetric(ctx.root, {
      target: due.target, tip: due.tip, verdict: 'PASS', seconds, base, admitted, ...(unverified.length ? { admittedUnverified: unverified } : {}), previous: due.validated, advanced, ...(advanced && casFrom !== (due.validated || null) ? { casFrom } : {}), fence: 'advance', failFast, ...(due.gateOverride ? { gateOverride: due.gateOverride } : {}), planBase: chain.planBase, planBaseReason: chain.reason, planInclude: chain.include.length, // (additive): the plan base, why, and the forced include count
    });
    observeFence(ctx.root, workdir, due.target, { tip: due.tip, verdict: 'PASS', identities: [], advanced, validatedClean: true, advancedAt, decision: 'advance', decidedBy: job.id }); // reads the live V before writing; names the deciding job
    // The PASS is the other half of the origin contract — with merge-first on, the
    // origin half must publish the tip the fence just accepted, never the admitted tip it pushed at
    // admission time. Injected (`syncCli.afterValidated`) so this module owns the DECISION and the
    // publish funnel stays the one place every push passes through.
    await afterValidated(ctx, due, deps);
    return { verdict: 'PASS', tip: due.tip, seconds, base, admitted, advanced };
  }
  // THIS run's bytes only. `logFile` is the file this run appended to, so the offset applies;
  // a gate that reported a log of its own is a file nothing of ours preceded, so it starts at 0.
  const logPath = result.logPath || logFile;
  const logText = await readLogText(logPath, { fromByte: logPath === logFile ? startOffset : 0 });
  const { verdict, identities: redIdentities } = verifierUnmeasured.verdictForRun(result, logText, workdir); if (verifier.run && verifier.run.logFile && typeof (deps.streamRed || streamRed).scanOnce === 'function') await (deps.streamRed || streamRed).scanOnce({ root: ctx.root, repoRoot: workdir, run: verifier.run, nowMs: Date.now() }); // Exit 3 is INCONCLUSIVE in the VERIFIER lane — never a nameless FAIL — unless this run's own log NAMED its failures the way the base-rerun triage reads them (`triage.failingFilesFromLog`: the runner's terminal `FAILED (N file(s)):` list plus the export-layout rows), which then ride in below as normal test identities so quarantine-first applies and the queue can act on them (`gate.js` keeps the FAIL shape the landing-JOB path reads). This is the LAST scan before the base rerun / settle, so a parallel group whose section is dumped only when the group ends is minted here and the settle absorbs it, never missed (`scanOnce` never throws). The scan carries `repoRoot: workdir` (the VERIFIED checkout), so a unit it mints is spelled against the verified repo, never this code's own tree
  const infra = verifierFailFast.infraRun(logText) || result.reason === gate.UNMEASURED_REASON; // A vanished run root judges nothing; nor does a run the gate itself recorded as unmeasured
  // `inconclusivePhasesFromLog` names this run's INCONCLUSIVE phases (never failures). The identities are appended AFTER the infra strip — a named test file is exactly what keeps the run a FAIL.
  const identitySet = verifierFailFast.stripInfraRunIdentities(failureAttribution.attributePhaseIdentities(failureIdentity.identitiesFromLog(logText, { portStarved: deps.portStarved === true, root: workdir }).identities, logText, { root: workdir }), logText).concat(redIdentities);
  const unmeasuredPhases = failureIdentity.inconclusivePhasesFromLog(logText, identitySet);
  // Persisted spelling stays the identityKey string; reason/loadAttributed only decide.
  const identities = identitySet.map(failureIdentity.identityKey);
  const loadAttributed = identitySet.filter((identity) => identity.loadAttributed).map(failureIdentity.identityKey);
  // BEFORE the row, because the decision is part of it — and read BEFORE the base rerun appends
  // anything of its own (the offset is what keeps the two runs apart). The same classification is
  // handed to `settleCulprit` below, so a holding FAIL pays ONE base rerun, never two.
  const classified = infra ? null : await classifiedNewIdentities({ ctx, due, workdir, logText, verdict });
  const introduced = classified && !classified.triaged.skipped ? classified.identities : null;
  // The four coverage sources — the tip ledger, main's CURRENT-head ledger, the
  // OPEN main-red debt WITHOUT the at-or-before-V bound, and the OPEN fix-requests — gathered in ONE call.
  // Every read degrades to "covers nothing" and none may throw; the same object feeds BOTH calls.
  const coverage = await quarantineIdentity.readFenceCoverage({ ctx, workdir, due });
  // Decisions read the objects (loadAttributed); the row keeps key strings.
  const decision = fenceDecision({ verdict, identities: identitySet, newIdentities: introduced, validated: due.validated, triageSkipped: triageBudgetSkipped(classified), ...coverage });
  // The same inputs, read for the reason origin is not moving (null on an advance).
  const holdReason = fenceHoldReason({ verdict, identities: identitySet, newIdentities: introduced, validated: due.validated, triageSkipped: triageBudgetSkipped(classified), ...coverage });
  const cutHold = verifierFailFast.holdForInfra({ ...verifierFailFast.holdForCut({ decision, holdReason, cut: verifierFailFast.cutRun(logText) }), infra });
  // The TIP RERUN (`verifier-tip-rerun.js`): a `new_failure`/`load_attributed` hold replays every identity
  // of the run's ACCOUNTING SET, once, alone, on the tip the gate just failed; origin advances only if all
  // pass. This call hands the SEED (classified new identities, or the load-attributed ones); `tipReplaySet`
  // grows it to every re-runnable identity of the FAIL the base did not prove red at V (verifier-load lane).
  const tipRerun = await verifierTipRerun.rerunTipIdentities({
    ctx, due, workdir, jobId: job.id, logText, identities: identitySet, unmeasured: unmeasuredPhases, introduced: (cutHold.tipRerunAllowed && cutHold.holdReason === 'load_attributed') ? identitySet.filter((identity) => identity.loadAttributed) : (cutHold.tipRerunAllowed ? introduced : null), decision: cutHold.decision, holdReason: cutHold.holdReason, classified, deps,
  });
  const flaky = tipRerun.advance === true;
  const advances = cutHold.decision === 'advance_no_new' || cutHold.decision === 'advance_accounted' || flaky;
  const { advanced, advancedAt } = advances ? advanceValidated(workdir, due) : { advanced: false, advancedAt: null };
  queue.recordVerifyMetric(ctx.root, {
    target: due.target, tip: due.tip, verdict, seconds, base, reason: result.reason || null, identities,
    fence: flaky ? 'advance_flaky' : cutHold.decision, failFast, ...(due.gateOverride ? { gateOverride: due.gateOverride } : {}),
    planBase: chain.planBase, planBaseReason: chain.reason, planInclude: chain.include.length, // (additive)
    ...(advances ? { previous: due.validated, advanced } : {}),
    ...(flaky ? { flaky: tipRerun.flaky } : {}),
    ...(tipRerun.row ? { tipRerun: tipRerun.row } : {}),
  });
  // The reason's own list PLUS the run's FAILED phase identities (see `holdKeysFor`).
  const holdKeys = failureIdentity.holdKeysFor({ reason: cutHold.holdReason, identities, introduced, loadAttributed, quarantined: failureIdentity.quarantinedFilesFromLog(logText) }); // (incident): a file this run itself excused is not a hold identity
  observeFence(ctx.root, workdir, due.target, { tip: due.tip, verdict, identities, advanced, advancedAt, decision: flaky ? 'advance_flaky' : cutHold.decision, accounted: (!flaky && cutHold.decision === 'advance_accounted') ? accountFor(accountedRuleSet({ introduced, identities: identitySet, triageSkipped: triageBudgetSkipped(classified) }), { ...coverage, openDebt: coverage.publishedDebt }).accounted : null, holdReason: flaky ? null : cutHold.holdReason, holdJobId: job.id, holdIdentities: holdKeys, holdNewIdentities: introduced ? introduced.map(failureIdentity.identityKey) : null, holdUnmeasured: unmeasuredPhases.map(failureIdentity.identityKey), validatedClean: false, holdNarrow: due.milestone || null }); // reads the live V before writing; the decision word; decidedBy derives from holdJobId in observeFence
  // Part 2: the ONE selection-miss call per verify FAIL, AFTER the verdict row above and off the
  // decision path — it returns nothing a decision reads and swallows its own failure, so it can never
  // change the verdict, a hold or a quarantine. The run's own list AND the classified-new subset (plus
  // the log, for the export-layout openers) are handed over: `introduced` alone is EMPTY on an advance_no_new/debt FAIL, which recorded nothing for the run's own reds (a verify).
  if (verdict === 'FAIL') {
    selectionMiss.recordSelectionMisses(ctx, {
      base, tip: due.tip, identities, introduced: introduced ? introduced.map(failureIdentity.identityKey) : null, logText,
    }).catch(() => { /* expected: recordSelectionMisses reports and swallows its own failures; never awaited, never a verdict input */ });
  }
  if (advances) {
    // Every identity this run named already fails at V (or, for `advance_flaky`, passed alone on the
    // tip), so there is no culprit to record; the fence moves onto the tip the gate DID see, as on PASS.
    reconcileAdmitted(workdir, due.tip); // no row here carries `admitted`; the pending jobs survive for the run that contains them
    await afterValidated(ctx, due, deps);
    // A FAIL-advance still owes the red a row, a quarantine and a fix request — never a flake.
    if (!flaky) await settleCulprit({ ctx, due, logText, base, classified, debt: true, fence: cutHold.decision }).catch((error) => { /* REPORT: a debt settle is a side effect on the advance path, never a verdict about main */ console.error(`[land] debt settle failed for ${due.tip}: ${(error && error.message) || error}`); });
    return {
      verdict, tip: due.tip, seconds, base, identities, advanced, fence: flaky ? 'advance_flaky' : cutHold.decision,
      ...(flaky ? { flaky: tipRerun.flaky, tipRerun: tipRerun.row } : {}),
    };
  }
  // The FAIL is narrowed onto the LANDED commits between the fence and this tip — main
  // already moved, so this is evidence (and, when the policy allows, one revert), never a notice to a
  // session. A scan that cannot run is reported on its own row and never turns the verifier's
  // verdict into an error.
  const scan = infra ? null : await settleCulprit({ ctx, due, logText, base, classified }); // re-verified, never quarantined
  return { verdict, tip: due.tip, seconds, base, identities, fence: cutHold.decision, culprit: scan };
}

// --- The post-merge culprit scan ------------------------------------------------------

// How many open post-merge culprits `land status` lists (the fence summary's `open` slice).
// Nothing is woken any more, so
// this is a DISPLAY bound only — the first few are the ones a reader can act on.
const OPEN_CULPRIT_LIST_MAX = 8;

// The scan's members, in chain order: `{ id, tip, jobId, job }`. The job that produced a landed commit
// is the queue record whose `train` is that commit (`admitOne`/`runSingle` write it), so the verdict can
// be recorded on the job that owns the commit. A commit with no such record (an admission by another
// runner, or a landing that did not come through this queue) still takes part in the search — it just
// has no job to carry the verdict. Pure.
function landedMembers(chain, records) {
  const byTrain = new Map();
  const byLanded = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    if (!record) continue;
    // `landedCommit` is a member's OWN commit in its train's chain, which is the only key a
    // multi-member train can be split on (every member shares `train`). It is read FIRST; `train`
    // stays as the fallback so every record written before this field existed still resolves.
    if (record.landedCommit && !byLanded.has(record.landedCommit)) byLanded.set(record.landedCommit, record);
    if (record.train && !byTrain.has(record.train)) byTrain.set(record.train, record);
  }
  return chain.map((tip) => {
    const job = byLanded.get(tip) || byTrain.get(tip) || null;
    return { id: job ? job.id : `commit-${shortSha(tip)}`, tip, jobId: job ? job.id : null, job };
  });
}

// The identities the verifier's FAIL INTRODUCED — T's log minus what V already reproduces.
// The classification, with V standing in for the base: a failure main was already red on at the
// last verified tip is main's debt, never a landed member's, and does not trigger a scan.
//
// A base rerun that did not FINISH for a file judged nothing about it, so this run
// carries no classification to certify (or blame) the tip with. It is reported as UNMEASURED — `skipped`
// non-null, `identities` empty — which is exactly the shape the fence already refuses to advance on
// (`fenceDecision` reads a null classified subset as `hold`) and the shape `settleCulprit` already reads
// as `unrunnable` without waking anybody. The files stay named on the run's own identity list (the
// gate log), so the row says which file could not be measured, never that it introduced something.
async function newIdentities({ ctx, config, workdir, base, logText, jobId }) {
  const triaged = await triage.triageFailures({ workdir, base, root: ctx.root, jobId, logText, config });
  if (Array.isArray(triaged.inconclusiveOnBase) && triaged.inconclusiveOnBase.length) {
    const named = triaged.inconclusiveOnBase.map((entry) => `${entry.file} (${entry.why})`).join(', ');
    return { triaged: { ...triaged, skipped: `the base rerun did not finish for ${named}` }, identities: [] };
  }
  const parsed = train.failedFilesFromLog(logText, { root: workdir });
  const phaseOf = new Map(parsed.lints.map((entry) => [entry.cmd, entry.phase]));
  // The file set is `newFailing` whenever base
  // ANSWERED — the files the rerun did not reproduce. When the base rerun was SKIPPED because the file
  // count exceeded `triage.maxFiles`, `newFailing` is empty by construction and this train's files ride
  // on `unresolvedFailing` (the files base was never asked about). Without this fallback such a red
  // reaches the queue with ZERO test units, so `selectUnits` can select nothing and the run is
  // unresolved. The identity carries `file`/`cases`/`loadAttributed` so a reader can act on it directly;
  // `identityKey()` reads none of them, so every persisted key is byte-identical.
  const files = triaged.newFailing.length ? triaged.newFailing : (triaged.unresolvedFailing || []);
  const identities = files.map((file) => ({
    kind: 'test', phase: '', key: file, project: train.launcherFor(file).launcher.dir || '.',
    file, cases: [], loadAttributed: false,
  }));
  for (const cmd of triaged.lintNew) {
    const phase = phaseOf.get(cmd) || '';
    identities.push({ kind: 'lint', phase, key: cmd, project: failureIdentity.PHASE_PROJECT[phase] || '.' });
  }
  return { triaged, identities };
}

// The post-merge VERDICT — the evidence (identities, rerun command, verifierTip, and,
// when the queue reverted the culprit, `reverted`/`revertJob`) recorded on the CULPRIT's own job record
// for `land status` / `land inspect`. Nothing is written on any other member, and no `wake` text is ever
// produced: the landing queue owns the fix, so no member, submitter or culprit session is told, woken or
// asked about a red on main. Returns the job id the record was written on, or null when the culprit (or
// its job) is absent — there is nothing to record.
function recordPostMergeVerdict(ctx, culpritMember, identities, verifierTip, reverted = null) {
  if (!culpritMember || !culpritMember.job) return null;
  const rerun = identities.map(culprit.rerunCommand).join('; ');
  queue.updateJob(ctx.root, culpritMember.job.id, {
    postMergeCulprit: {
      identity: identities.length === 1 ? failureIdentity.identityKey(identities[0]) : null,
      identities: identities.map(failureIdentity.identityKey),
      rerun,
      verifierTip,
      // `revertJob` + `at` are the stable pair the CTM landing sweep keys its 'outcome:reverted' notice on.
      ...(reverted ? { reverted, revertJob: reverted.jobId } : {}),
      at: queue.nowIso(),
    },
  });
  return culpritMember.job.id;
}

// One scan, one row. `settleCulprit` never throws: a scan that cannot run is `reason`-ed on its row.
// The fallbacks (`unrunnable`, `budget`, `too_few_members`) narrow to no single culprit,
// so they record NO verdict — nothing is woken, told or asked anywhere on this path.
//
// This adds two things to that shape, both of them evidence-first: every held FAIL with a
// NEW identity is recorded on the main-red ledger, and a reproduced culprit — `found`, or the
// `found_at_tip` confirmation of a batch of one / a chain no prefix reproduced — is reverted by
// `auto-revert.js` when the policy allows. The row says which of the two happened (`revert:
// { jobId, commit }` or `revert: { skipped: <reason> }`), and the culprit's own record carries the
// evidence through `recordPostMergeVerdict`.
//
// `classified` is the classification the fence decision already paid for, reused here when it
// was measured against THIS scan's base (`classifiedNewIdentities` returns the base it used). A run
// that classified against V and a scan whose base is V are the same measurement, so the cost
// assertion ("ONE base classification plus the probes") still holds.
async function settleCulprit({ ctx, due, logText, base, classified = null, debt = false, fence = null, identities: measured = null }) {
  const workdir = ctx.cwd;
  const target = due.target;
  const verifierTip = due.tip;
  // The SAME id the run's gate used: the scan's worktrees/logs are named after the run they belong to.
  const jobId = verifierJobId(target, verifierTip);
  const row = (entry) => queue.recordVerifyCulpritMetric(ctx.root, { target, verifierTip, base, ...entry });
  if (!base) return row({ reason: 'no_base' });
  if (!debt && !culprit.scanEnabled()) return row({ reason: 'scan_off' });
  const members = landedMembers(landedChain(workdir, base, verifierTip), queue.listJobs(ctx.root));
  if (!members.length) return row({ reason: 'no_landed_commits' });
  let diagnosis = Array.isArray(measured) ? { triaged: { skipped: null }, identities: measured.map(failureIdentity.parseIdentityKey).filter(Boolean), base } : (classified && classified.base === base ? classified : null);
  if (!diagnosis) {
    try {
      diagnosis = { ...(await newIdentities({ ctx, config: due.config, workdir, base, logText, jobId })), base };
    } catch (error) {
      /* REPORT: a base classification that threw is not a verdict about a landed member — the scan
         reports itself unrunnable and no submitter is woken on a failure nobody measured */
      diagnosis = { triaged: { skipped: error.code || error.message }, identities: [], base };
    }
  }
  const identities = diagnosis.identities;
  const keys = identities.map(failureIdentity.identityKey);
  const skipped = diagnosis.triaged.skipped || null;
  // The ONE immediate decision per held FAIL, taken at once, BEFORE the
  // identity-count early returns — a phase-only red has no "new" identity but is exactly what the rule must
  // act on. `LAND_NEVER_BLOCK=0` restores the original scan byte for byte.
  // `recordPostMergeVerdict` is injected, not required back: `never-block-settle -> merge-first` is a
  // dependency-lint cycle, and this module already owns the record (the ONE path is reused).
  if (debt || neverBlock.neverBlockEnabled()) {
    return neverBlockSettle.settle({ ctx, due, logText, base, members, diagnosis, jobId, row, deps: { recordVerdict: recordPostMergeVerdict }, ...(debt ? { debt: true, fence } : {}), ...(Array.isArray(measured) ? { identities: diagnosis.identities } : {}) });
  }
  // A fallback that narrows to no single culprit records no verdict at all.
  const blunt = (reason, extra = {}) => row({
    reason, detail: skipped, identities: keys, ...extra,
  });
  if (!identities.length) {
    // Nothing NEW: main was already red on this at the last verified tip, or the log named no
    // identity at all. No scan, and no verdict — there is nothing this landing introduced.
    return row({ reason: skipped ? 'unrunnable' : 'no_new_identity', detail: skipped, identities: [] });
  }
  // The ledger, once per NEW identity and BEFORE any verdict about which member is to blame — a
  // held FAIL is main's debt whatever the scan manages to narrow it to.
  // LAND_FIRST=0 restores the pre-land-first scan byte for byte: no ledger write, no tip probe.
  const landFirstOn = landFirst.landFirstEnabled();
  if (landFirstOn) autoRevert.recordVerifierMainRed(ctx.root, { identityKeys: keys, base, batchId: jobId });
  if (skipped) return blunt('unrunnable');
  // The tip confirmation. A batch of ONE landed member has no prefix to halve between, and a
  // longer chain whose prefixes all came back clean leaves T as the one tree nobody re-ran — so both ask
  // `reproducesAt` once, on the tip the gate judged, and both blame the LAST member (T's own builder)
  // with the `found_at_tip` reason when it reproduces.
  let found = null;
  let tipProbe = null;
  if (members.length < 2 && !landFirstOn) return blunt('too_few_members');
  if (members.length < 2) {
    tipProbe = await culprit.reproducesAt({ workdir, commit: verifierTip, identities, root: ctx.root, jobId, config: due.config });
    if (!tipProbe.reproduced) {
      return blunt('too_few_members', { tipProbe: { reason: tipProbe.reason, runs: tipProbe.runs, seconds: tipProbe.seconds } });
    }
    found = { reason: 'found_at_tip', index: members.length - 1, runs: tipProbe.runs, seconds: tipProbe.seconds, identity: tipProbe.identity };
  } else {
    found = await culprit.findCulprit({
      workdir, base, members, identities, root: ctx.root, jobId, config: due.config, maxRuns: culprit.maxRunsFromEnv(),
    });
    if (found.reason === 'not_reproduced' && !landFirstOn) {
      return row({ reason: 'not_reproduced', runs: found.runs, seconds: found.seconds, identities: keys });
    }
    if (found.reason === 'not_reproduced') {
      tipProbe = await culprit.reproducesAt({ workdir, commit: verifierTip, identities, root: ctx.root, jobId, config: due.config });
      if (!tipProbe.reproduced) {
        return row({
          reason: 'not_reproduced',
          runs: found.runs,
          seconds: found.seconds,
          identities: keys,
          tipProbe: { reason: tipProbe.reason, runs: tipProbe.runs, seconds: tipProbe.seconds },
        });
      }
      found = { reason: 'found_at_tip', index: members.length - 1, runs: tipProbe.runs, seconds: tipProbe.seconds, identity: tipProbe.identity };
    }
  }
  if (found.reason === 'unproven') return row({ reason: 'unproven', runs: found.runs, seconds: found.seconds, identities: keys });
  if (found.reason === 'found' || found.reason === 'found_at_tip') {
    const blamed = members[found.index];
    const identity = identities.find((candidate) => failureIdentity.identityKey(candidate) === failureIdentity.identityKey(found.identity)) || found.identity;
    // The revert, when the policy allows it, BEFORE the record — so `revertJob` names the
    // revert job it just created. At most one revert per call, and nothing here may throw: a decision or
    // a build that says no is reported on the row, and the verdict is recorded either way.
    let revertField = { skipped: 'no_job' };
    let reverted = null;
    try {
      const decision = autoRevert.revertDecision({ found, culpritJob: blamed.job, culpritFiles: autoRevert.commitTouchedPaths(workdir, blamed.tip) }); // (incident): a ledger-only culprit is refused, not reverted
      if (decision.revert) {
        const built = await autoRevert.buildRevert(workdir, {
          commit: blamed.tip, tip: verifierTip, jobId: blamed.jobId, identities: [identity],
        });
        if (built.ok) {
          const job = autoRevert.enqueueRevert(ctx.root, workdir, {
            culpritJob: blamed.job, revert: built, identities: [identity], verifierTip, culpritCommit: blamed.tip,
          });
          revertField = { jobId: job.id, commit: built.commit };
          reverted = { jobId: job.id, commit: built.commit, ref: built.ref };
        } else {
          revertField = { skipped: built.reason };
        }
      } else {
        revertField = { skipped: decision.reason };
      }
    } catch (error) {
      /* REPORT: the revert path threw — the row says so and the verdict below is recorded either way */
      revertField = { skipped: 'error', detail: error && (error.code || error.message) };
    }
    recordPostMergeVerdict(ctx, blamed, [identity], verifierTip, reverted);
    return row({
      reason: found.reason,
      jobId: blamed.jobId,
      commit: blamed.tip,
      index: found.index,
      identity: failureIdentity.identityKey(identity),
      label: culprit.identityLabel(identity),
      rerun: culprit.rerunCommand(identity),
      runs: found.runs,
      seconds: found.seconds,
      identities: keys,
      revert: revertField,
      ...(tipProbe ? { tipProbe: { reason: tipProbe.reason, runs: tipProbe.runs, seconds: tipProbe.seconds } } : {}),
    });
  }
  // `budget`/`unrunnable` narrow to no culprit, so they record no verdict.
  return blunt(found.reason, { runs: found.runs, seconds: found.seconds });
}

// `advanceValidated` + its observation writer live in ./fence-advance (a lost CAS re-reads the live V and retries; every observation records the live ref — incident); both are re-exported below.

// The PASS's origin half, injected by `bin/land.js` as `syncCli.afterValidated`. REPORTED, never
// thrown: the fence already advanced, so a publish that fails is not a verdict about main — the next
// landing or `land sync` publishes the same tip through the same funnel. The wrapper delegates to
// its own module (publish record FIRST, then the post-advance lint re-run). Every
// advance also runs the quarantine RELEASE SWEEP (a PASS releases a proven-green row; REPORT + swallow).
async function afterValidated(ctx, due, deps) {
  try { await require('./auto-quarantine').releaseSweep({ ctx, due }); } catch (error) { /* REPORT: a release sweep is a side effect on the advance path, never a verdict about main */ console.error(`[land] release sweep failed for ${due && due.tip}: ${(error && error.message) || error}`); }
  return require('./post-advance-lint-rerun').afterValidated(ctx, due, deps);
}

// --- Part 3: `land status` -----------------------------------------------------------

/**
 * The fence at a glance, for `land status`: the tip origin is allowed to hold, how far behind main it
 * is, every open post-merge culprit, and whether that fence has gone STALE. `null` when
 * merge-first is off — a repository that never took it has nothing fenced, and its status stays
 * byte-identical to before.
 */
function statusSummary({ workdir, root = null, config, now = Date.now() }) {
  if (!fenceEnabled(config)) return null;
  const target = config.target;
  const validated = validatedTip(workdir, target);
  const tip = revParseOrNull(workdir, train.targetRef(target));
  const open = [];
  for (const job of queue.listJobs(root)) {
    if (!job || job.state !== 'landed' || !job.postMergeCulprit) continue;
    open.push({ jobId: job.id, ...job.postMergeCulprit });
  }
  const held = root ? readFenceState(root) || {} : {};
  const debt = held.holdReason ? null : (validated && tip && tip !== validated && isAncestor(workdir, validated, tip) && open.length ? open[0] : null);
  const reason = held.holdReason || (debt ? 'open_jobs' : null);
  return {
    target,
    tip,
    validated,
    ...require('./drift-brake').driftReading(workdir, { validated, tip }), // `behind` plus, when over `LAND_MAX_UNVERIFIED`, the `drift` reading `land status` prints — ONE walk of `V..tip` (the inline require is this file's 1500-line-cap idiom).
    stale: root ? fenceStaleness(root, workdir, target, now) : null, // the EM's narrowing disclosure rides the same observation read: what the last run's `narrowDue` decided, so `statusLines` can print when narrowing bought nothing — see ./fence-status `narrowingLine`
    open: open.slice(0, OPEN_CULPRIT_LIST_MAX), narrowing: root ? held.holdNarrow || null : null,
    fenceHold: reason ? { reason, jobId: (held.holdReason ? held.holdJobId : debt.jobId) || null, identities: (held.holdReason ? held.holdIdentities : debt.identities) || [], at: (held.holdReason && held.holdAt) || null } : null,
  };
}

// The printed lines (`validated: … STALE (…)`, the hold line, one line per open culprit) live in
// ./fence-status; `statusReport` below is still the ONE caller, and `statusLines` is re-exported.

// The whole of `land status`'s fence section in ONE call — the JSON payload and the printed lines —
// so bin/land.js (its file-size freeze) gains two lines rather than a block. `null` for a repo that
// never took merge-first, which is what keeps that repo's payload byte-identical to before.
// This is the ONE caller that writes the stale-fence alarm, and it writes it at most once per V.
function statusReport({ workdir, root = null, config, now = Date.now() }) {
  const summary = statusSummary({ workdir, root, config, now });
  if (!summary) return null;
  const alarm = alarmFenceStale(root, summary.stale);
  return {
    payload: {
      sha: summary.validated, tip: summary.tip, behind: summary.behind, open: summary.open, fenceHold: summary.fenceHold,
      stale: summary.stale, narrowing: summary.narrowing || null, alarm: alarm ? { validated: alarm.validated, behind: alarm.behind, since: alarm.since, at: alarm.at } : null,
    },
    lines: statusLines(summary, { root }),
  };
}

module.exports = {
  ADMISSION_LINT_HEADER,
  BASE_LINT_HEADER,
  LINT_PHASES,
  OPEN_CULPRIT_LIST_MAX,
  FENCE_STALE_MS,
  FENCE_STALE_RUNS,
  FENCE_HOLD_REASONS,
  validatedRef,
  advanceValidated,
  admissionMode,
  admissionEnabled,
  fenceEnabled,
  fenceTip,
  originHalfTip,
  validatedTip,
  fenceDecision,
  fenceHoldReason,
  bootstrapValidated,
  bootstrapFence,
  fenceStaleMs,
  fenceStatePath,
  noteFenceObservation,
  fenceStaleness,
  alarmFenceStale,
  statusSummary,
  statusLines,
  statusReport,
  lintChain,
  lintIdentity,
  mergedTreeLints,
  mergedTreeTests,
  testsEnabled,
  testsRow,
  combinationToTest,
  admitTestsJobId: mergeFirstTests.admitTestsJobId,
  admissionFacts: require('./admission-facts').admissionFacts, // The cluster's own module; the seam stays here
  // the draw loop, moved out at this file's 1500-line cap. Cycle fix: this module REQUIRES
  // `./admission-draw`, so the loop must not require it back — the admission API it drives is injected.
  admitMembers: (ctx, members, token, signal, deps) => admissionDraw.admitMembers(ctx, members, token, signal, deps, {
    admissionEnabled, admissionMode, admitBatchEnabled, admitTrain,
  }),
  recordAdmission: require('./admission-facts').recordAdmission,
  admitBatchEnabled,
  inconclusiveExhausted,
  admitTrain,
  landTrainMembers, // exported for the refusal test (the seam in front of train.landTrain)
  landedChain,
  landedMembers,
  newIdentities,
  recordPostMergeVerdict,
  settleCulprit,
  verifierTick,
  verifierNeeded,
  verifierDue,
  verifyOnce,
  verifierSettled,
  verifierState,
  recordAdmitted, // test seam: seed the per-process admitted list (the overlap regression cases)
  verifierReset,
  verifierInFlight,
  verifierJobId,
  idleWait,
};
