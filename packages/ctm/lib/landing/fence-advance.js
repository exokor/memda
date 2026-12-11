'use strict';
// The validated-tip fence's MOVER and its WRITER, lifted out of `merge-first.js` (which sits at the
// 1500-line file-size ceiling) so the two concurrency fixes below live in ONE place each.
//
// The failure: two post-merge verifies of main overlapped, BOTH starting from V (= `refs/landing/validated/main`).
// Run A gated a tip, PASS, and its CAS advanced the ref. Run B gated a DESCENDANT tip, PASS later,
// `advanced:false`. Afterwards `fence-state.json` named a validated tip while the ref held a different
// one — the state file went BACKWARDS and a verified PASS on a descendant of V was dropped.
//
// Two root causes, one fix each:
//
//   1. `advanceValidated` CASed on `refs/landing/validated/<target>` with expected old value = the V read
//      when the run STARTED. If another run moved V meanwhile, the CAS threw `cas_lost` and the function
//      returned `{advanced:false}` with NO re-check against the live V — the verified PASS was dropped.
//      The fix: on a lost CAS, RE-READ the live V and, when it is a strict ancestor of `due.tip`, retry the
//      CAS from there (bounded). The fence is never moved to a commit that is not a descendant of the live V.
//
//   2. Every writer passed `validated: due.validated` — the START-time V — so a run that lost its CAS (or
//      wrote after another run had already moved V) recorded a `validated` OLDER than the ref. The fix:
//      `observeFence` reads the live ref IMMEDIATELY BEFORE writing and records THAT, so `fence-state.json`
//      can never name a V the ref has already moved past. (The reverse race is covered too: a run whose
//      advance is later superseded by another run records the superseding V, never its own tip.)
//
// `merge-first.js` re-exports `advanceValidated` unchanged, so the public contracts still hold (the probe
// injects it as `deps.advance`; `verify-cli`'s default mover IS this function — never a lookalike copy).
//
// The dependency runs one way: `merge-first.js → fence-advance.js → {fence, fence-status, git}`, none of
// which requires this module or `merge-first.js` back (no cycle — `tools/dependency-lint.js`).

const { casUpdateRef, isAncestor } = require('./git');
const { validatedRef, validatedTip } = require('./fence');
const { noteFenceObservation } = require('./fence-status');

// How many CAS re-reads one advance may make before giving up (a fence that keeps moving under us is left
// to the next tick, exactly as a single lost CAS was before this fix).
const ADVANCE_ATTEMPTS = 3;

// `git merge-base --is-ancestor` that answers `false` (never throws) for an object git cannot resolve: an
// unresolvable ancestor is not an ancestor, so the caller leaves the fence alone.
function safeIsAncestor(workdir, ancestor, descendant) {
  if (!ancestor || !descendant) return false;
  try {
    return isAncestor(workdir, ancestor, descendant);
  } catch (error) {
    /* REPORT: the object is gone or the directory is not a repository — not an ancestor, so nothing moves */
    return false;
  }
}

/**
 * CAS-advance the fence from V to the tip that was verified, re-reading V on a lost race.
 *
 * The first attempt uses the run's START-time V (`due.validated`, `''` when the fence did not exist); a
 * LOST CAS (another run moved V) re-reads the live ref and, when it is a strict ancestor of `due.tip`,
 * retries from there — bounded by `ADVANCE_ATTEMPTS`. A live V that already IS `due.tip`, that descends
 * from it, or that is unrelated leaves the ref untouched (never moved backwards, never moved sideways).
 *
 * @returns {{advanced: boolean, advancedAt: number|null, validated: string|null, casFrom: string|null}}
 *          `validated` is the live V AFTER the call; `casFrom` is the value the winning CAS swapped from
 *          (`null` when nothing was swapped). Backward compatible: callers that only destructure
 *          `advanced`/`advancedAt` are unaffected.
 */
function advanceValidated(workdir, due) {
  const ref = validatedRef(due.target);
  let from = due.validated === null || due.validated === undefined ? '' : String(due.validated);
  for (let attempt = 0; attempt < ADVANCE_ATTEMPTS; attempt += 1) {
    try {
      casUpdateRef(workdir, ref, due.tip, from);
      return { advanced: true, advancedAt: Date.now(), validated: due.tip, casFrom: from || null };
    } catch (error) {
      if (!error || error.code !== 'cas_lost') {
        /* REPORT: a non-CAS git failure leaves the fence exactly where it is — the next tick re-reads it */
        return { advanced: false, advancedAt: null, validated: validatedTip(workdir, due.target), casFrom: null };
      }
    }
    const live = validatedTip(workdir, due.target);
    // A fence that is already at — or ahead of — the verified tip is left alone: moving it would be a
    // backwards/sideways move the run never proved. A vanished ref is likewise not ours to recreate here.
    if (!live || live === due.tip || !safeIsAncestor(workdir, live, due.tip)) {
      return { advanced: false, advancedAt: null, validated: live, casFrom: null };
    }
    from = live;
  }
  return { advanced: false, advancedAt: null, validated: validatedTip(workdir, due.target), casFrom: null };
}

/**
 * The fence OBSERVATION writer: read the live V IMMEDIATELY before writing, so `fence-state.json` can never
 * record a `validated` the ref has already moved past — the writer half of the regression.
 *
 * `advanced` is claimed only when the live ref really is the run's `tip` at write time; a run whose advance
 * was superseded (another run moved V further) records the SUPERSEDING V with `advanced:false`, never its
 * own stale tip. Everything else is passed through to `noteFenceObservation` unchanged.
 *
 * Every observation is labelled with WHAT decided V — `decision` (the fence decision word)
 * and `decidedBy` (the verify job id). A caller that already passes `holdJobId` (the FAIL path) needs no
 * second spelling: `decidedBy` falls back to it, so the deciding job is named on BOTH paths from one field.
 */
function observeFence(root, workdir, target, { tip = null, advanced = false, advancedAt = null, decision = null, decidedBy = null, ...observation } = {}) {
  const live = validatedTip(workdir, target);
  const moved = advanced === true && live !== null && live === tip;
  return noteFenceObservation(root, {
    ...observation, decision, decidedBy: decidedBy || observation.holdJobId || null, validated: live, tip, advanced: moved, advancedAt: moved ? advancedAt : null,
  });
}

/**
 * Split a run's admitted jobs by whether their landed commit is contained in the tip the run verified.
 * A job whose commit is NOT an ancestor-or-equal of `tip` was admitted WHILE the run was in flight —
 * its commit lands after `tip` — so it is kept PENDING for the next run rather than attributed here (and
 * then cleared, which is how the run that actually contains it never listed it). A job with no known
 * commit keeps the old behaviour (attributed) but is flagged in `unverified` — never silently dropped.
 *
 * @param {Array<{id: string, commit?: string|null}>} entries the per-process admitted list
 * @returns {{admitted: string[], unverified: string[], pending: Array<{id: string, commit: string|null}>}}
 *          job-id strings in `admitted`/`unverified` (metric rows keep the id-string shape).
 */
function partitionAdmitted(entries, workdir, tip) {
  const admitted = [];
  const unverified = [];
  const pending = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || !entry.id) continue;
    // No known commit: attributed (the old behaviour) but flagged, so a reader can tell it was never
    // proved to be on `tip`.
    if (!entry.commit) { admitted.push(entry.id); unverified.push(entry.id); continue; }
    if (entry.commit === tip || safeIsAncestor(workdir, entry.commit, tip)) admitted.push(entry.id);
    else pending.push(entry);
  }
  return { admitted, unverified, pending };
}

module.exports = { ADVANCE_ATTEMPTS, advanceValidated, observeFence, partitionAdmitted, safeIsAncestor };
