'use strict';
// An incident: the LATER submission of a branch
// whose EARLIER commits were auto-reverted must not land unless the landing carries the reverted change
// again.
//
// WHAT WENT WRONG. A job landed, its land-first verifier failed it, and the queue auto-reverted it. The
// SAME branch then submitted again with a tip still descending from the reverted commits, and it landed:
// because the culprit commits were already merged, git kept the revert in place while the new work landed
// on top of it — every worker launch then failed until the revert was itself re-landed.
//
// THE RULE. Before merge-first admission lands a member `J`, look for a LANDED revert `R` (within
// `RECENT_MS`) whose culprit `C = jobs[R.revertOf.jobId]` is J's own branch or an ancestor of J's tip.
// Compute the merge result tree `M = git merge-tree --write-tree <target> <J.tip>` (no worktree, no
// index touched; a conflict is left to the conflict preview). Then, against M:
//   * "revert still in effect" — R's own diff (R's landed commit vs its first parent) reverse-applies
//     cleanly to M; and
//   * "re-land carried"        — C's landed diff (C's landed commit vs its first parent) reverse-applies
//     cleanly to M.
// HOLD `J` (reason `revert_pending`) IFF revert-in-effect AND NOT re-land-carried. Any git error, or
// both/neither true, is a NON-ANSWER: the member is NOT held (fail open) and one progress line says why.
//
// MODELLED ON `quarantine-release-admission.js#refuseUnvalidated`: the same pre-CAS refusal, the same
// ONE hold/release machinery, and the same late-bound release seam. `queue-holds.js#releaseRevertPendingHolds`
// is this module's release half (the twin of `releaseFenceHolds`); it takes `revertPendingFor` from the
// seam, so `queue-holds.js` carries NO require edge back into this file (the test-reach hub budget).
//
// PURE APART FROM THE INJECTED GIT RUNNER: every git read goes through `gitRun`, so the unit tier can
// drive the whole truth table with no repository, and production passes `./git.js#runGitRaw`.

const path = require('path');
const { runGitRaw, mergeTree, openMergeTreeScratch } = require('./git');

// The typed refusal reason. The admission row carries it VERBATIM, so a reader can join the row to the
// hold on one value (the same contract `quarantine_release_unvalidated` has).
const REASON = 'revert_pending';
// `by` on the hold record, beside `quarantine_release_fence`.
const BY = 'revert_pending_admission';
// A landed revert older than this is not a candidate. The incident's window is days; an old revert has
// long been re-landed or its culprit superseded, and walking ancient history is not this rule's job.
const RECENT_MS = 14 * 24 * 60 * 60 * 1000;
// The job kinds this rule NEVER measures — the queue's own jobs, never "a later submission of the branch
// whose commits were reverted". A `revert` is what UN-does a culprit, so holding it would keep main
// broken (the exact opposite of the point) and the auto-revert could never land; a `sync` publish job has
// no submitter to act on a hold (`queue-holds.js#holdJobLocked` refuses one outright, so a refusal here
// would write an admission row with no hold); `quarantine`/`regenerate` are the queue fixing itself.
const SKIP_KINDS = Object.freeze(['revert', 'sync', 'quarantine', 'regenerate']);

function textOf(value) {
  return typeof value === 'string' && value ? value : null;
}

// The commit a landed job PUT on the target: its own chain/train commit. `merge-first.js` records a
// member's own commit as `landedCommit`; the gate-first path records the train as `train`. A job with
// neither cannot be measured — the caller skips that candidate (a non-answer, never a hold).
function landedCommitOf(job) {
  return textOf(job && job.landedCommit) || textOf(job && job.train);
}

// The culprit's landed commit. `revertOf.commit` is what the revert recorded at build time (the same
// sha); `C.landedCommit`/`C.train` is where the culprit job itself says it landed.
function culpritCommitOf(revert, culprit) {
  return landedCommitOf(culprit) || textOf(revert && revert.revertOf && revert.revertOf.commit);
}

// `true` when the job landed inside the window. An unreadable stamp is NOT recency: the candidate is
// skipped (fail open — a hold is never taken on a non-answer).
function isRecent(job, now) {
  const stamps = job && job.timestamps && typeof job.timestamps === 'object' ? job.timestamps : {};
  const at = Date.parse(stamps.landed || stamps.gated || '');
  return Number.isFinite(at) && (now - at) <= RECENT_MS;
}

// `git diff <commit>^1 <commit>` — a commit's OWN change (its first-parent delta). Two-tree, so a merge
// commit contributes the net change it carried in. `null` when git cannot name it (a root commit, a
// missing object), which is a non-answer.
function firstParentDiff(cwd, commit, gitRun) {
  const res = gitRun(cwd, ['diff', '--no-color', `${commit}^1`, commit]);
  if (!res || res.status !== 0) return null;
  const patch = String(res.stdout || '');
  return patch.trim() ? patch : null;
}

// Does `patch` REVERSE-apply cleanly to the tree `tree`? The check runs against a TEMPORARY index
// (`GIT_INDEX_FILE`) seeded from `tree` with `git read-tree`, so the real index and the worktree are
// never touched. The temp index lives inside a scratch directory `./git.js` creates and removes (the
// `openMergeTreeScratch` plan), so this module adds no fs call of its own.
//
// The reverse-apply is the whole question: a diff's reverse applies iff the tree already carries the
// diff's POST-image. So R's revert diff reverse-applies iff M still has the revert in effect, and C's
// culprit diff reverse-applies iff M has re-introduced the culprit.
//
// Answers true / false / null: `null` is "git could not say" (a failed read-tree, an apply that exited
// with anything but 0/1) — a non-answer the caller must never turn into a hold.
function reverseApplies(cwd, tree, patch, gitRun) {
  if (!patch) return null;
  const scratch = openMergeTreeScratch(cwd);
  try {
    const env = { GIT_INDEX_FILE: path.join(scratch.cwd, 'revert-pending-index') };
    const read = gitRun(cwd, ['read-tree', tree], { env });
    if (!read || read.status !== 0) return null;
    const res = gitRun(cwd, ['apply', '--cached', '--check', '-R'], { env, input: patch });
    if (!res) return null;
    if (res.status === 0) return true;
    if (res.status === 1) return false;
    return null;
  } finally {
    scratch.close();
  }
}

// `git merge-base --is-ancestor` through the injected runner. Anything but exit 0 is `false` — the
// caller has already decided that a non-answer never becomes a hold.
function isAncestorOf(cwd, ancestor, descendant, gitRun) {
  const res = gitRun(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
  return Boolean(res) && res.status === 0;
}

// The landed reverts whose culprit is J's branch, or an ancestor of J's tip. Each entry is the PAIR
// `{ revert, culprit }` the walk needs, deduped by revert id so a list carrying the same record twice is
// not walked twice.
function candidatesFor({ cwd = null, job, jobs = [], now = Date.now(), gitRun } = {}) {
  const byId = new Map();
  for (const entry of jobs) {
    if (entry && entry.id !== undefined && entry.id !== null) byId.set(String(entry.id), entry);
  }
  const out = [];
  const seen = new Set();
  for (const revert of jobs) {
    if (!revert || revert.kind !== 'revert') continue;
    if (revert.state !== 'landed') continue;
    if (seen.has(revert.id)) continue;
    if (!isRecent(revert, now)) continue;
    const culprit = byId.get(String(revert.revertOf && revert.revertOf.jobId));
    if (!culprit) continue;
    // J's tip already contains R's landed revert commit: the branch has SEEN the revert (it was cut from,
    // or merged, a main that carries it), so merging J cannot bring C back. Skip on both the sameBranch
    // and ancestor paths. Without this every branch cut from main after R landed matched C as an
    // ancestor and was held while the revert stood un-relanded.
    const revertCommit = landedCommitOf(revert);
    if (revertCommit && job.tip) {
      let seenRevert = false;
      try {
        seenRevert = isAncestorOf(cwd, revertCommit, job.tip, gitRun);
      } catch (error) {
        /* expected: an unreadable ancestry is a non-answer here — fall through to the culprit test */
        void error;
        seenRevert = false;
      }
      if (seenRevert) continue;
    }
    // The same branch, or the culprit's tip already reachable from J's tip (a branch that merged the
    // culprit under another name).
    const sameBranch = Boolean(culprit.branch) && culprit.branch === job.branch;
    let ancestor = false;
    if (!sameBranch && culprit.tip && job.tip) {
      try {
        ancestor = isAncestorOf(cwd, culprit.tip, job.tip, gitRun);
      } catch (error) {
        /* expected: an unreadable ancestry is a non-answer — the candidate is skipped, never held */
        void error;
        ancestor = false;
      }
    }
    if (!sameBranch && !ancestor) continue;
    seen.add(revert.id);
    // The match path rides the pair, so the verdict and the hold can name HOW the branch
    // matched — `same_branch` (its own branch was reverted, so reverting the revert IS the re-land) versus
    // `ancestor` (it inherited the culprit's commits from before the revert, so it must merge main instead).
    out.push({ revert, culprit, matchedBy: sameBranch ? 'same_branch' : 'ancestor' });
  }
  return out;
}

/**
 * The RULE, for ONE member. Pure apart from `gitRun` (the git runner, defaulting to `./git#runGitRaw`)
 * — no queue state, no clock beyond `now`.
 *
 * @returns {{hold: boolean, reason: string, revertJobId?: string, culpritJobId?: string,
 *            revertCommit?: string, culpritCommit?: string, matchedBy?: 'same_branch'|'ancestor'}}
 *            `hold: true` only when a candidate is
 *            PROVABLY still reverted in the merge result and the re-land is not carried by it. Every
 *            other path — no candidate, a merge conflict, a git error, both or neither true — is a
 *            non-answer and returns `hold: false` with the reason (the caller reports the git-error
 *            case on one progress line).
 */
function revertPendingFor({ cwd = null, target = 'main', job = null, jobs = [], now = Date.now(), gitRun = runGitRaw } = {}) {
  if (!cwd || !job || !job.tip) return { hold: false, reason: 'no_tip' };
  // The queue's own jobs are not measured at all (`SKIP_KINDS`): the answer is a non-answer, and the
  // caller keeps the member without a hold and without an admission row.
  if (SKIP_KINDS.includes(job.kind)) return { hold: false, reason: 'kind_skipped' };
  let candidates;
  try {
    candidates = candidatesFor({ cwd, job, jobs, now, gitRun });
  } catch (error) {
    /* expected: a git failure while reading candidates is a non-answer — never a hold */
    return { hold: false, reason: 'git_error', detail: (error && error.message) || String(error) };
  }
  if (!candidates.length) return { hold: false, reason: 'no_candidate' };
  // M = the result of merging J's tip into the target. A conflict is the conflict preview's business:
  // this rule is skipped for J (rule 2), never forced.
  let merged;
  try {
    merged = mergeTree(cwd, target, job.tip);
  } catch (error) {
    /* expected: an uncomputable merge-tree is a non-answer — fail open */
    return { hold: false, reason: 'git_error', detail: (error && error.message) || String(error) };
  }
  if (!merged || !merged.tree || (Array.isArray(merged.conflicts) && merged.conflicts.length)) {
    return { hold: false, reason: 'merge_conflict' };
  }
  const tree = merged.tree;
  try {
    for (const { revert, culprit, matchedBy } of candidates) {
      const revertCommit = landedCommitOf(revert);
      const culpritCommit = culpritCommitOf(revert, culprit);
      if (!revertCommit || !culpritCommit) continue; // unmeasurable candidate -> skip
      const revertInEffect = reverseApplies(cwd, tree, firstParentDiff(cwd, revertCommit, gitRun), gitRun);
      if (revertInEffect !== true) continue; // not provably still reverted -> not this candidate
      const relandCarried = reverseApplies(cwd, tree, firstParentDiff(cwd, culpritCommit, gitRun), gitRun);
      if (relandCarried === false) {
        return {
          hold: true,
          reason: REASON,
          revertJobId: revert.id === undefined || revert.id === null ? null : String(revert.id),
          culpritJobId: (revert.revertOf && revert.revertOf.jobId) || null,
          revertCommit,
          culpritCommit,
          // How the branch matched, so the hold's remedy can follow it (`holdText`).
          matchedBy,
        };
      }
      // relandCarried === true (the branch already re-lands the culprit) or null (git could not say):
      // this candidate does not hold, and a non-answer never does.
    }
  } catch (error) {
    /* expected: any git failure inside the walk is a non-answer — fail open, never hold */
    return { hold: false, reason: 'git_error', detail: (error && error.message) || String(error) };
  }
  return { hold: false, reason: 'not_pending' };
}

// The job list, or `[]` — an unreadable store is "nothing to compare against", never a throw out of
// admission (REPORT disposition, exactly as `refuseUnvalidated` treats an unmeasurable range).
function listJobsOrEmpty(root) {
  try {
    const jobs = require('./queue').listJobs(root);
    return Array.isArray(jobs) ? jobs : [];
  } catch (error) {
    /* REPORT: an unreadable job store means the rule cannot be measured — the member is not refused */
    void error;
    return [];
  }
}

// `refs/heads/<target>` through the git runner, or null — the one read the ADMISSION path needs from
// git beyond the rule itself (the release sweep passes its own tip in). Never throws.
function readTip(cwd, target) {
  if (!cwd || !target) return null;
  try {
    const res = runGitRaw(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${target}`]);
    const sha = res && res.status === 0 ? String(res.stdout || '').trim() : '';
    return sha || null;
  } catch (error) {
    /* expected: an unreadable target ref records no tip — the sweep re-measures that hold every pass */
    void error;
    return null;
  }
}

/**
 * Split a merge-first DRAW into the members admission may still consider and the ones it may not — the
 * same disposition `refuseUnvalidated` gives: a refused member is HELD ALONE (in place, its submitter
 * told why) while every other member of the draw lands exactly as it would have.
 *
 * @returns {object[]} the members NOT refused, in the caller's own order.
 */
function refuseRevertPending({ ctx, deps, workdir, config, members = [] } = {}) {
  const target = (config && config.target) || 'main';
  const progress = deps && typeof deps.progress === 'function' ? deps.progress : () => {};
  const jobs = listJobsOrEmpty(ctx.root);
  // Nothing landed is nothing to compare against — the rule cannot fire and costs no git read.
  if (!jobs.length) return members;
  const targetTip = readTip(workdir, target);
  const keep = [];
  for (const member of members) {
    let verdict;
    try {
      verdict = revertPendingFor({ cwd: workdir, target, job: member, jobs });
    } catch (error) {
      /* REPORT: a rule that cannot run is a non-answer — the member is kept, never held on it */
      progress(`job ${member.id}: revert-pending admission not measured (${(error && error.message) || error}) — not refused`);
      keep.push(member);
      continue;
    }
    if (!verdict || !verdict.hold) {
      if (verdict && verdict.reason === 'git_error') {
        progress(`job ${member.id}: revert-pending admission not measured (${verdict.detail || 'git error'}) — not refused`);
      }
      keep.push(member);
      continue;
    }
    // The typed refusal, on the admission metric row (the record `land stats` reads), BEFORE the hold —
    // the same split `refuseUnvalidated` makes: the row is the verdict, the hold is the queue state.
    require('./admission-facts').recordAdmission(ctx.root, member, {
      status: 'refused',
      reason: REASON,
      facts: { base: null, train: member.tip },
      seconds: 0,
    });
    require('./queue').holdJob(ctx.root, member.id, {
      reason: require('./queue-holds').HOLD_REASON_REVERT_PENDING,
      by: BY,
      // This refusal ends a take that produced NO verdict about the member's own
      // code — nothing was gated, main is simply not ready for it — so the start is given back. Without
      // it, hold → release → re-take burns the cap (`LAND_MAX_UNCHANGED_STARTS`) and fails a job no gate
      // ever judged. `refundedStarts` is idempotent and never goes below zero.
      refundStart: true,
      // What the hold NAMES, on the RECORD rather than only in the sentence, so the text can be
      // re-rendered from facts and a reader can join the hold to the two jobs without parsing prose.
      // `targetTip` is the head the hold was measured against; the release sweep re-measures only when
      // it has moved past this (a hold whose tip could not be read is re-measured every pass).
      // `matchedBy` is the match path, so `holdText` can give the right remedy for this branch.
      revertPending: {
        revertJobId: verdict.revertJobId,
        culpritJobId: verdict.culpritJobId,
        revertCommit: verdict.revertCommit,
        culpritCommit: verdict.culpritCommit,
        matchedBy: verdict.matchedBy,
        targetTip,
      },
      evidence: { batchId: (member.batch && member.batch.id) || null, revertJobId: verdict.revertJobId, culpritJobId: verdict.culpritJobId },
    });
    progress(`job ${member.id}: merge-first REFUSED before landing (${REASON}) — main carries auto-revert ${verdict.revertJobId} of ${verdict.culpritJobId}, and this branch still holds the reverted commits; the other members of the draw are unaffected`);
  }
  return keep;
}

module.exports = {
  REASON,
  BY,
  RECENT_MS,
  SKIP_KINDS,
  revertPendingFor,
  refuseRevertPending,
};
