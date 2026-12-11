'use strict';
// The
// DESTINATION POINTER — where did a dead job's work end up?
//
// A job that will never be re-picked (`blocked`, `parked_conflict`, `canceled`, `failed`, retired)
// carries `landedAs` when its work can be PROVEN to be in the target; otherwise it stays flagged and
// the accounting pass reports it in `unaccounted[]`. Detection order:
//
//   1. exact ancestry  — the EXISTING reader (`execution-progress.inspectInclusion`, itself built on
//                        `git.isAncestor`). A second ancestry reader is forbidden, so this module
//                        never writes one: it calls that one.
//   2. patch-id        — `git cherry` equivalence (the one implementation lives in
//                        `lib/landing/git.js#cherryEquivalent`; there is no second copy here).
//   3. tree equality   — `git rev-parse <c>^{tree}` on the job's commit and the target's.
//   4. declared        — an operator/agent states the link explicitly.
//
// THE ONE RULE: an inconclusive prober NEVER fabricates a landing. When no arm
// proves the work is in the target the record reads `detectedBy:'unknown'`, and the callers
// (`queue/parts/02-main-red.js#retireJobLocked`, `contained-settle.js`) write NO `landedAs` field at
// all — the job stays flagged. `git cherry` is KNOWN TO BE WEAK on this repository (a history
// rewrite defeats patch-id equivalence), so `unknown` is a first-class, expected outcome and never a
// bug: "stays flagged" is a designed answer, not a failure.
//
// BOUNDED WORK. Every arm costs a CONSTANT number of git children — one for ancestry, one
// for patch-id, at most two for tree equality (the job's commit and the target's), one for a
// declared link's resolution — and none of them is a `rev-list` walk, so the cost of the prober does
// not grow with history length. It runs on a timer-driven pass, so that bound is a requirement, not
// an optimisation.
//
// WHY THE TREE READER IS REACHED THROUGH `git.js`: `lib/landing/proof.js` requires
// `./queue`, which loads `queue/init/01.js` -> `queue/parts/02-main-red.js` -> THIS module, so a
// static `require('./proof')` here would close a four-module require cycle that
// `tools/dependency-lint.js` fails (its baseline holds `cycles: 0`, and this repository never raises a
// ratchet outside a reviewed commit). The reader therefore lives in `lib/landing/git.js` — the
// directory's leaf — and `proof.js` re-exports it as `treeOf`, so there is exactly ONE
// `rev-parse <commit>^{tree}` implementation and both readers use it. A caller may still inject its
// own reader.

const git = require('./git');
const progress = require('./execution-progress');

// The `detectedBy` vocabulary. Deliberately a frozen set: a reader may branch on these strings,
// and a new literal here would be an API change, not an implementation detail.
const DETECTED_BY = Object.freeze({
  ANCESTOR: 'ancestor-proven',
  PATCH_ID: 'patch-id',
  TREE_EQUAL: 'tree-equal',
  DECLARED: 'declared',
  // The two arms `lib/landing/superseded-held.js` adds for a HELD job
  // whose rebased resubmission already landed under another id. They are `detectedBy` spellings on the
  // same `landedAs` record the arms above write — `TITLE_MATCH` when every commit subject of the held
  // job appears among a same-session landed job's subjects, `CONTENT_CONTAINED` when the target carries
  // the same blob for every path the held job changed. Both are proven evidence, so both count as a
  // destination pointer (`accounting.js#hasPointer`); the arm that produced them is the only thing that
  // differs from the ancestry/patch-id/tree-equal arms above.
  TITLE_MATCH: 'title-match',
  CONTENT_CONTAINED: 'content-contained',
  UNKNOWN: 'unknown',
});

function nowIso(ms) {
  return new Date(ms === undefined ? Date.now() : ms).toISOString();
}

function tipOf(job) {
  return job && typeof job.tip === 'string' && job.tip ? job.tip : null;
}

// A probe whose only other outcome is "git could not answer" returns null rather than throwing: an
// unreadable probe is not evidence, and the caller treats it as "this arm did not prove anything".
// REPORTED nowhere on purpose — a failed probe is the ordinary state on a repository whose objects
// have been rewritten, and the caller's `unknown` is the report.
function unreadable(fn) {
  try {
    return fn();
  } catch (error) {
    /* expected: git could not answer for this arm (a missing object, a branch gone under us, a
       repository this process cannot read). "No answer" is not a landing — see the header's ONE
       RULE — so the arm simply fails and the next one is tried. */
    void error;
    return null;
  }
}

// The ancestry reader: injected when a caller supplies its own probe (tests, or a caller that already
// owns one), else `inspectInclusion`'s own `isAncestor` over `cwd`.
function ancestryReader(cwd, injected) {
  if (typeof injected === 'function') return injected;
  if (typeof cwd !== 'string' || !cwd) return null;
  return (ancestor, descendant) => git.isAncestor(cwd, ancestor, descendant);
}

// The patch-id reader: injected when supplied, else `git cherry` via the one lifted implementation.
function cherryReader(cwd, injected) {
  if (typeof injected === 'function') return injected;
  if (typeof cwd !== 'string' || !cwd) return null;
  return (upstream, head) => git.cherryEquivalent(cwd, upstream, head);
}

// The tree reader. `proof.treeOf` may be passed in by a caller; the default is `git.treeOf`, which is
// the SAME implementation `proof.js` re-exports under that name — the reader exists once,
// in the directory's leaf, and neither caller forks it.
function treeReader(cwd, injected) {
  if (typeof injected === 'function') return injected;
  if (typeof cwd !== 'string' || !cwd) return null;
  return (commit) => git.treeOf(cwd, commit);
}

// Where did this dead job's work end up? Ancestry -> patch-id -> tree equality -> declared.
// Returns the record shape `{ jobId, branch, commit, detectedBy, at }`. An inconclusive probe
// returns `detectedBy:'unknown'` — the caller decides whether to write it (it must not).
function findLandedAs(job, opts = {}) {
  const at = nowIso(opts.now);
  const record = {
    jobId: job && job.id !== undefined ? job.id : null,
    branch: job && typeof job.branch === 'string' && job.branch ? job.branch : null,
    // `commit` names THIS job's commit — the one whose work is proven to be in the target. For the
    // ancestry arm it is a commit the target's history contains; for the content arms (`patch-id`,
    // `tree-equal`) it is the job's own commit whose content already exists in the target; a
    // `declared` link may name a different one. It is never a guess: `unknown` leaves it null.
    commit: null,
    detectedBy: DETECTED_BY.UNKNOWN,
    at,
  };
  if (!job || typeof job !== 'object') return record;
  const tip = tipOf(job);
  const targetCommit = typeof opts.targetTip === 'string' && opts.targetTip ? opts.targetTip : null;
  const cwd = typeof opts.cwd === 'string' && opts.cwd ? opts.cwd : null;

  // 1. exact ancestry — the ONE reader. `inspectInclusion` is total: a probe that throws or
  //    answers anything but a boolean yields `included: null`, never `false` and never `true`.
  const probe = ancestryReader(cwd, opts.probe);
  if (tip && targetCommit && probe) {
    const row = (progress.inspectInclusion([job], targetCommit, probe) || [])[0] || null;
    if (row && row.included === true) {
      return { ...record, commit: tip, detectedBy: DETECTED_BY.ANCESTOR };
    }
  }

  // 2. patch-id equivalence — `git cherry <target> <tip>` marks the tip `-` when a patch-equivalent
  //    commit already exists in the target. Weak on this repository (header): a miss here is normal.
  const cherry = cherryReader(cwd, opts.cherry);
  if (tip && targetCommit && cherry) {
    const equivalent = unreadable(() => cherry(targetCommit, tip));
    if (equivalent && typeof equivalent.has === 'function' && equivalent.has(tip)) {
      return { ...record, commit: tip, detectedBy: DETECTED_BY.PATCH_ID };
    }
  }

  // 3. tree equality — the job's commit and the target's commit carry the same tree.
  const tree = treeReader(cwd, opts.treeOf);
  if (tip && targetCommit && tree) {
    const jobTree = unreadable(() => tree(tip));
    const targetTree = jobTree ? unreadable(() => tree(targetCommit)) : null;
    if (jobTree && targetTree && jobTree === targetTree) {
      return { ...record, commit: tip, detectedBy: DETECTED_BY.TREE_EQUAL };
    }
  }

  // 4. declared — an operator/agent states the link. The activation offset of the four arms
  //    (listed last): a git-proven arm always outranks a statement.
  const declared = opts.declared;
  if (declared && typeof declared === 'object') {
    const commit = typeof declared.commit === 'string' && declared.commit
      ? declared.commit
      : tip;
    if (commit) {
      return {
        ...record,
        jobId: declared.jobId !== undefined ? declared.jobId : record.jobId,
        branch: typeof declared.branch === 'string' && declared.branch ? declared.branch : record.branch,
        commit,
        detectedBy: DETECTED_BY.DECLARED,
      };
    }
  }

  return record;
}

// The write-side helper: the record to store as `landedAs`, or NULL when nothing proved a landing.
// Callers spread it conditionally — `landedAs: landedAsOf(...)` writes no field when it is null,
// which is what keeps an inconclusive probe from looking like a landing.
function landedAsOf(job, opts = {}) {
  const record = findLandedAs(job, opts);
  return record.detectedBy === DETECTED_BY.UNKNOWN ? null : record;
}

// The patch FRAGMENT a caller spreads into a terminal write's patch object — `{ landedAs }`
// when a landing is proven, `{}` when it is not. `queue.finishJob` spreads its patch straight onto the
// record, so this is what keeps "no proof, no field" a property of the call site rather than a
// rule each caller has to remember: `...provenance.landedAsPatch(job, { cwd, targetTip })` can never
// write `landedAs: null` and can never write a fabricated record.
function landedAsPatch(job, opts = {}) {
  const record = landedAsOf(job, opts);
  return record ? { landedAs: record } : {};
}

module.exports = { DETECTED_BY, findLandedAs, landedAsOf, landedAsPatch };
