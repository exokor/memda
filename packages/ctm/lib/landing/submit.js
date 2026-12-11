'use strict';
// Submit-time landing decisions: the config/conflict precheck, the job record a fresh submit writes, and the
// resolution of the session's OWN active job on the branch (re-tip a queued job, chain behind a
// running one, refuse a rewritten branch). Kept out of `bin/land.js` so the CLI stays under its
// file-size freeze; every function here is called from `cmdSubmit`.

const { landingError, revParse, runGitRaw, isAncestor, mergeTree } = require('./git');
const train = require('./train');
const queue = require('./queue');
// The ONE reader of the "queue intake closed" switch (lib/landing/intake.js).
const intake = require('./intake');
// The final-review landing gate.
const { finalReviewPrecheck } = require('./final-review-gate');
// The remedy table is the
// ONE place a refusal learns how to hand the author its base, so the payload is built here and in
// `lib/landing/forward.js#relayRefusal` from the same builder.
const { conflictRemedy, refusalCarry } = require('./remedies');

// The job-record contract version `bin/land.js` also stamps on the jobs it writes.
const CONTRACT = 1;

function branchRef(name) {
  return `refs/heads/${name}`;
}

// An explicit `--title` is the author's and survives a later re-tip, so the record says whether
// the title was explicit; the fallback subject is the commit's own, never an empty string.
function commitSubject(cwd, rev) {
  const res = runGitRaw(cwd, ['log', '-1', '--format=%s', rev]);
  const subject = res.status === 0 ? res.stdout.trim() : '';
  return subject || rev.slice(0, 12);
}

// The conflict paths the queue itself owns — a `landing.regenerate[]` or `landing.refresh[]` entry's
// glob covers them, so the runner resolves them without a human. `train.globMatch` is the very matcher
// the runner uses for `matchingRegenerateEntries`, so the precheck and the resolve cannot disagree.
function pathCoverage(config, conflicts) {
  const entries = []
    .concat(config && Array.isArray(config.regenerate) ? config.regenerate : [])
    .concat(config && Array.isArray(config.refresh) ? config.refresh : []);
  const owns = (file) => entries.some((entry) => Array.isArray(entry.paths) && entry.paths.some((pattern) => train.globMatch(pattern, file)));
  return { covered: conflicts.filter(owns), uncovered: conflicts.filter((file) => !owns(file)) };
}

// The submit-time config + conflict precheck, shared by a FRESH submit and
// a re-tip/chain of the session's own job so both paths behave identically. Throws
// `config_gates_missing` or `conflict_at_submit` (recorded as a refusal, and thrown BEFORE any
// re-tip, so a refused re-tip leaves the queued job untouched). Returns the `conflictPreview` a
// new/re-tipped job starts life with (null unless `--queue-anyway` took a conflict the queue cannot
// resolve). `mergeTree` is the runner's own oracle and writes no commit object.
function submitPrecheck(ctx, config, cwd, branch, tip, session, opts) {
  // The FINAL-REVIEW gate runs FIRST — before the config check and before
  // `mergeTree`, and long before any job record exists — so a fresh submit and a re-tip of the
  // session's own queued job are refused identically, and a refused submit creates no job.
  // It records its own refusal through `queue.recordRefusal`, the way the two refusals below do, and
  // does nothing at all for a worktree that is not on the final-review policy.
  finalReviewPrecheck({ cwd, tip, target: config.target }, {
    ...(opts && opts.finalReviewDeps ? opts.finalReviewDeps : {}),
    recordRefusal: (entry) => queue.recordRefusal(ctx.root, { session, branch, ...entry }),
  });
  if (!config.gates.length) {
    throw landingError(
      'config_gates_missing',
      `no landing.gates configured in ${config.configDir} and no test command detected; a queue that gates nothing is not a queue`,
      { configDir: config.configDir },
    );
  }
  const targetTip = revParse(cwd, branchRef(config.target));
  const merged = mergeTree(cwd, targetTip, tip);
  let conflictPreview = null;
  if (merged.conflicts.length) {
    const { uncovered, covered } = pathCoverage(config, merged.conflicts);
    // `targetTip` (the base the precheck merged against) rides the refusal as `base`, beside the
    // target ref and the honest remedy — so the author is told WHAT to merge, not only which paths
    // conflict. `conflictRemedy()` is the ONE remedy table's answer (lib/landing/remedies.js).
    const targetRef = branchRef(config.target);
    const remedy = conflictRemedy();
    if (uncovered.length && !opts.flags.has('queue-anyway')) {
      // The second refusal, recorded the same way (the file is only written when the
      // submit really is refused — `--queue-anyway` is an acceptance, not a refusal).
      // The refusal row names the paths it refused on — every conflict,
      // and the `uncovered` subset a human must resolve (`covered` is the queue's own to regenerate).
      // The row also carries the base and the target ref (written only when passed — see `recordRefusal`).
      queue.recordRefusal(ctx.root, { reason: 'conflict_at_submit', session, branch, paths: merged.conflicts, uncovered, base: targetTip, targetRef });
      throw landingError(
        'conflict_at_submit',
        `${branch}@${tip.slice(0, 12)} conflicts with ${config.target} on ${uncovered.join(', ')}; merge ${config.target} into the branch first, or pass --queue-anyway`,
        refusalCarry({ paths: merged.conflicts, uncovered, covered, base: targetTip, targetRef, remedy }),
      );
    }
    // Either every path is owned by a regenerate/refresh entry (the runner resolves it) or the
    // submitter said `--queue-anyway`: only a conflict the QUEUE cannot resolve starts life with a
    // preview. The preview carries the same `{base, targetRef, remedy}` the refusal does.
    conflictPreview = uncovered.length
      ? { base: targetTip, targetRef, remedy, paths: merged.conflicts, checkedAt: queue.nowIso() }
      : null;
  }
  return conflictPreview;
}

// The record a fresh submit (or a chain) writes. `chainedAfter` is present only when this job
// queues right behind the session's own running job, so a plain submit stays byte-identical to what a
// pre-change submit wrote.
function buildJobRecord({ ctx, config, cwd, branch, tip, session, opts, level, reason, by, via = 'submit', conflictPreview, chainedAfter = null, publicationAdmission = null, program = null }) {
  return {
    contract: CONTRACT,
    id: queue.newJobId(),
    repo: ctx.common,
    branch,
    tip,
    title: opts.values.title || commitSubject(cwd, tip),
    // An explicit `--title` survives a later re-tip; record that it was explicit so
    // `retipQueuedJob` can tell it apart from a derived one.
    titleExplicit: Boolean(opts.values.title),
    submittedBy: { session, pid: process.pid, cwd },
    state: 'queued',
    reason: null,
    // The level is the flag or `normal`; the audit trail opens with the `from: 'normal'`
    // entry only when the job was not submitted normal (a normal job has nothing to record).
    priority: level,
    // `via` says how the level arrived — `submit` for a local submit, `forward` for a job imported
    // from a mirror (whose packet carried the level). The entry shape is unchanged either way.
    priorityHistory: level === 'normal' ? [] : [{ from: 'normal', to: level, reason, via, at: queue.nowIso(), by }],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    conflictPaths: [],
    // The preview the job starts life with — null unless the submitter took a conflict the
    // queue cannot resolve with `--queue-anyway` (a covered conflict IS resolved by the runner).
    conflictPreview,
    overlapWithTarget: [],
    policySource: config.policySource,
    runnerPid: null,
    timestamps: { queued: queue.nowIso() },
    gateLog: null,
    // This job queues right behind the session's own running job (absent for a fresh submit, so
    // the record is byte-identical to what a pre-change submit wrote).
    ...(chainedAfter ? { chainedAfter } : {}),
    // The owner-grant admission the CLI guard proved — ABSENT on an ordinary submit, so
    // the record stays byte-identical to what a pre-change submit wrote.
    ...(publicationAdmission ? { publicationAdmission } : {}),
    // The program the lane (or the batch env) named — ABSENT on an ordinary, non-program
    // submit, so its record too stays byte-identical to what a pre-change submit wrote.
    ...(program ? { program } : {}),
  };
}

// What this submit did to the session's OWN job on `branch`.
//   - a rewritten branch (the job's tip is no longer an ancestor of `tip`) → `tip_not_descendant`,
//     recorded as a refusal, touching nothing;
//   - the job is still `queued` → re-tip it IN PLACE (id, position and priority kept);
//   - the job is already running (or the re-tip lost the race with the runner) → chain a NEW job
//     right behind it (`chainedAfter`), never mutating the running tip the runner already read.
// Returns `{ job, retipped, chainedAfter, preempt }`; `preempt` is set only for a fresh urgent job.
function resolveOwnJob({ ctx, config, cwd, branch, tip, session, opts, level, reason, by, via = 'submit', publicationAdmission = null, program = null }) {
  // A FROZEN queue accepts no new work. This runs FIRST — before the re-tip/chained write,
  // before the config/conflict precheck and before `finalReviewPrecheck` — so a submit (CLI, the CTM
  // `memda_landing_submit` child, or a forward import, which all reach here) gets the ONE answer a
  // closed queue gives, and no job file is written. The idempotent same-tip re-submit never reaches this
  // function (`cmdSubmit` returns the existing job at its own `if (job)` branch first), so a job created
  // before the switch still answers for itself. `cwd` is the queue's own repository: the submitter's
  // worktree for a local submit, the integrator repo for a forward import.
  const refusal = intake.intakeRefusal(intake.readIntake(cwd), branch);
  if (refusal) {
    queue.recordRefusal(ctx.root, { reason: 'intake_closed', session, branch });
    throw landingError('intake_closed', refusal.message, { branch });
  }
  let job = null;
  let retipped = null;
  let chainedAfter = null;
  let preempt = null;
  const own = queue.ownActiveJob(ctx.root, session, branch);
  if (own && !isAncestor(cwd, own.tip, tip)) {
    // A rewritten branch (amend/rebase/reset) does not contain the job's tip. Refuse with the
    // ONE exact next step, recorded as a refusal event, and touch nothing.
    const next = `Run \`land cancel ${own.id}\` and submit again, or submit a commit built on ${own.tip.slice(0, 12)}.`;
    queue.recordRefusal(ctx.root, { reason: 'tip_not_descendant', session, branch });
    throw landingError(
      'tip_not_descendant',
      `job ${own.id} is ${own.state} at ${own.tip.slice(0, 12)}, and ${tip.slice(0, 12)} does not contain it`,
      { jobId: own.id, state: own.state, tip: own.tip, next_step: next },
    );
  }
  // The config + conflict precheck runs on `tip` exactly as for a fresh submit — a refused
  // `conflict_at_submit` must leave the queued job untouched (it throws before any write below).
  const conflictPreview = submitPrecheck(ctx, config, cwd, branch, tip, session, opts);
  if (own && own.state === 'queued') {
    // Re-tip the queued job in place (id, position and priority kept). If the runner took it
    // between `ownActiveJob` and this call the re-tip declines and we CHAIN instead.
    const r = queue.retipQueuedJob(ctx.root, own.id, {
      newTip: tip,
      title: opts.values.title || commitSubject(cwd, tip),
      conflictPreview,
    });
    if (r.ok) {
      job = r.job;
      retipped = { from: own.tip, to: tip };
    } else {
      chainedAfter = own.id;
    }
  } else if (own) {
    // Never mutate an in-progress job's tip — the runner has already read it. Chain a NEW job.
    chainedAfter = own.id;
  }
  if (!job) {
    job = buildJobRecord({ ctx, config, cwd, branch, tip, session, opts, level, reason, by, via, conflictPreview, chainedAfter, publicationAdmission, program });
    queue.enqueue(ctx.root, job);
    // A NEW job for this branch supersedes every prior BLOCKED job of the same
    // branch. Without this every retry of a blocked submit leaves the old blocked record behind —
    // `ownActiveJob` only ever sees an ACTIVE job, so nothing else ever retires it. A recorded
    // transition, never a delete; the branch's blocked history is retired (`retiredBy.kind ===
    // 'superseded'`, `retiredBy.jobId` = this job), not erased, and no verdict is written.
    queue.retireSupersededForBranch(ctx.root, branch, { jobId: job.id, actor: by });
    if (chainedAfter) queue.recordChained(ctx.root, { jobId: job.id, after: chainedAfter, session });
    // A FRESH urgent job asks for the running lower-ranked job to be stopped, the same
    // decision `land priority` makes — one implementation, called after the enqueue so the queue
    // already holds the new job when the request is written.
    if (level === 'urgent') preempt = queue.requestPreemptFor(ctx.root, job.id, { by, reason });
  }
  return { job, retipped, chainedAfter, preempt };
}

// A FORWARDED job must keep, on the integrator, the
// priority its author gave the mirror. The packet carries it; the integrator's import reads it back.
// These two are the ONE pair for the round trip (the shape `lib/landing/forward-program.js` established
// for the program), so the stamp and the reader can never drift.
//
// The stamp: `{priority, priorityReason}` for a non-normal job, `{}` for a normal one — so a plain,
// normal forward's packet stays byte-identical to a pre-change one (extra fields only, never a
// required one). The level comes from `queue.priorityOf`, the reason from `queue.jobSummary` (the read
// model `land status` renders), so the packet and the dashboard read one truth. `jobId` is looked up in
// `root`'s queue because the mirror's own sweep (sync-cli.js#forwardOrphanActive) builds its packet
// without the record in hand.
function forwardPriorityMeta(root, jobId) {
  let job = null;
  try {
    job = queue.readJob(String(root || ''), jobId);
  } catch {
    /* expected: an unreadable queue record names no priority — the packet carries none, which the
       integrator reads as a normal forward (never an inflation); the forward itself is unaffected */
    return {};
  }
  if (!job) return {};
  const level = queue.priorityOf(job);
  return level === 'normal' ? {} : { priority: level, priorityReason: queue.jobSummary(job).priorityReason };
}

// The level and reason a packet's `meta` carries, normalized for the integrator's import. An absent or
// unknown level is `normal` (never an inflation), and a reason rides only a non-normal level — the same
// guarantee `parsePriorityLevel` (bin/land.js) gives a local submit, but lenient: an older or hand-built
// packet without the fields is a plain normal forward, never a refusal.
function priorityFromMeta(meta) {
  const level = queue.PRIORITIES.includes(meta && meta.priority) ? meta.priority : 'normal';
  const raw = meta && typeof meta.priorityReason === 'string' ? meta.priorityReason : '';
  return { level, reason: level === 'normal' ? null : (raw || null) };
}

// --- A branch with no commit past the landing target is refused at SUBMIT time --------------
//
// Incident: the submitter's commit had not finished, so its branch still stood
// at the target's own tip. `land submit` accepted it, and the failure surfaced much later — on the
// FORWARD path, where `lib/landing/forward.js#buildPacket` runs
// `git bundle create … refs/heads/<branch> --not <base>` and git refuses an empty range ("Refusing to
// create empty bundle"), leaving the job `forward_failed` long after the author walked away. The same
// empty range would make the integrator's train land nothing. Neither is worth a queue slot, so the
// condition is decided HERE, where the author can still fix it.

// The ref the landing base is read from, resolved the way the rest of submit/forward resolves it:
// `forward.js#originTip` reads `<remote>/<target>` (the mirror's view of the target, `remote` =
// `config.publish.remote` else `origin` — the very ref `buildPacket` builds the bundle against), and a
// same-box landing merges onto the local target branch. Prefer the remote ref exactly as `originTip`
// does, and fall back to the local branch when there is no remote-tracking ref. Resolved by PROBE
// (`rev-parse --verify --quiet`), never assumed; null when neither ref resolves.
function landingBaseRef(cwd, config, run) {
  const target = config && typeof config.target === 'string' ? config.target : '';
  if (!target) return null;
  const remote = config.publish && config.publish.remote ? config.publish.remote : 'origin';
  for (const ref of [`refs/remotes/${remote}/${target}`, branchRef(target)]) {
    const res = run(cwd, ['rev-parse', '--verify', '--quiet', ref]);
    if (res.status === 0 && String(res.stdout || '').trim()) return ref;
  }
  return null;
}

// Refuse a submit whose tip carries no commit past the landing target — the branch is already
// contained in the target, so there is nothing to land. Fails OPEN on every other answer: an
// unresolvable target ref, an unreadable count or a `rev-list` that did not run prove nothing about
// the branch, and this check must never block a submit for a reason other than a proven-empty branch.
// `run` is the sync `runGitRaw`-shaped seam (`(cwd, args) => {status, stdout, stderr}`).
function assertCommitsPastTarget({ cwd, config, branch, tip, run }) {
  const runGit = typeof run === 'function' ? run : runGitRaw;
  const targetRef = landingBaseRef(cwd, config, runGit);
  if (!targetRef) return tip;
  const res = runGit(cwd, ['rev-list', '--count', `${targetRef}..${tip}`]);
  if (res.status !== 0) return tip;
  const count = Number.parseInt(String(res.stdout || '').trim(), 10);
  if (!Number.isFinite(count) || count > 0) return tip;
  throw landingError(
    'no_commits_to_land',
    `no commits to land: ${branch}@${String(tip).slice(0, 12)} is already contained in ${targetRef}; did the commit finish?`,
    { branch, tip, targetRef },
  );
}

module.exports = { commitSubject, pathCoverage, submitPrecheck, buildJobRecord, resolveOwnJob, forwardPriorityMeta, priorityFromMeta, assertCommitsPastTarget };
