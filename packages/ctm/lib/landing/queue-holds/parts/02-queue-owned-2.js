'use strict';
const S = require('../state');
const queueOwned = require('./01-queue-owned');
const path = require('path');
const PARKED_STATE = 'parked_conflict';
const HOLD_REASON_QUARANTINE_RELEASE = 'quarantine_release_unvalidated';
const HOLD_REASON_REVERT_PENDING = 'revert_pending';
const VALIDATED_REF = 'refs/landing/validated/main';
const CONTINUES_WHEN = 'from its current position when the new tip is submitted';
const FENCE_RELEASED_HOW = 'fence_cleared';
const FENCE_SUPERSEDED_ACTOR = 'release-fence-sweep';
const REVERT_RELEASED_HOW = 'relanded';



// The release half of a `gate_failed` hold on a queue-owned job. A `gate_failed` hold is
// evidence that the job failed against a PARTICULAR target tip (`queueOwnedRetry.tips`); the take about
// to run names the tip it will run against. A tip the job did NOT fail against means main MOVED under
// the hold — the failure is stale, and the job is runnable again in place, with nothing to resubmit.
//
// Nothing else is touched: only this reason, only a queue-owned job — and for one of those, a
// quarantine, the answer to "the tip moved" may be a cancel instead of a release (the ruling below).
// A hold whose released tip is the SAME is left exactly as it stands, so a job that fails repeatedly
// without main moving keeps its hold, its escalation and its position. An empty or unknown `targetTip`
// releases NOTHING — the one thing this must never do is release a hold for a reason nobody
// established.
//
// A release is not the only answer to "the tip moved" for a
// QUARANTINE. A quarantine job exists to hold `[skip]` entries that unstick main, so landing it for a
// test that passes now is a WRONG LANDING, not a stale hold. The injected `stillRed` reader answers
// from the verifier's own records ('red' | 'green' | 'unknown', see `queue-owned-policy.js`):
//   'red' (or no reader) — release as before, the hold is stale evidence and the job is runnable;
//   'green'              — CANCEL the job through the queue's existing terminal path (`finishJobLocked`,
//                          the write `land cancel` makes, with `reason: 'superseded_green'`), so the
//                          quarantine never lands, and record ONE metric row naming the job and the
//                          entries it was holding;
//   'unknown'            — leave the job HELD and record one metric row: unreadable evidence is never a
//                          green landing, and a hold is the safe side of that.
// Only a quarantine job with entries is asked, so no other job pays for the read. The reader is
// synchronous by contract (this whole function runs inside `state.withMutex`, which is not re-entrant).
// The entries a quarantine job HOLDS — `[]` for anything else, and for a RELEASE job
// (`quarantineOf.release === true`, `auto-quarantine.js#buildReleaseRecord`), which removes entries
// rather than adding them and is therefore exempt from the ruling above.
function queueOwnedQuarantineEntries(job) {
  const of = job && job.quarantineOf && typeof job.quarantineOf === 'object' ? job.quarantineOf : null;
  if (!of || of.release === true) return [];
  return Array.isArray(of.entries) ? of.entries.filter((entry) => entry && typeof entry === 'object') : [];
}

// The one metric row the ruling writes. `appendMetric` is the queue's own writer (it stamps the
// `contract` and appends to today's file); a caller that injected none writes nothing, and the ruling
// still holds — the record is telemetry, never the decision.
function appendQueueOwnedMetric(appendMetric, root, jobId, at, extra) {
  if (typeof appendMetric !== 'function') return;
  appendMetric(root, { jobId, at, ...extra });
}

// The entry FILES and test NAMES are what a reader needs; the ledger's `evidence`/`owner`/`expires`
// text stays in the job record it was read from, not in this row.
function releaseQueueOwned(root, targetTip, deps = {}) {
  const { readQueue, readJob, releaseHoldLocked, finishJobLocked = null, appendMetric = null, nowIso = null, stillRed = null } = deps;
  const tip = typeof targetTip === 'string' && targetTip.trim() ? targetTip.trim() : null;
  if (!tip) return 0;
  // The adoption bound is measured against ONE wall-clock read per sweep.
  // A job the queue OWNS (`isQueueOwned`) releases exactly as before; a job whose `gate_failed` hold was
  // escalated to a submitter who cannot act is ADOPTED once its age passes the bound, and releases by
  // the SAME rule from then on. A local, present submitter (no escalate) is never adopted.
  const now = Date.now();
  let released = 0;
  for (const id of readQueue(root).order) {
    const job = readJob(root, id);
    if (!job || !job.hold || job.hold.reason !== 'gate_failed') continue;
    if (!queueOwned.isQueueOwnedOrAdopted(job, now)) continue;
    if (queueOwned.queueOwnedRetryOf(job).tips.includes(tip)) continue;
    const entries = queueOwnedQuarantineEntries(job);
    if (entries.length && typeof stillRed === 'function') {
      const verdict = stillRed(root, job);
      const at = typeof nowIso === 'function' ? nowIso() : new Date().toISOString();
      if (verdict === 'green' && typeof finishJobLocked === 'function') {
        // The terminal patch `land cancel` writes (`{state:'canceled', reason, canceledBy,
        // stopRequest, timestamps}`), plus `hold: null`: the job is over, so the hold record goes with
        // it — a canceled job must not still read as held (`isHeld` is `Boolean(job.hold)`).
        finishJobLocked(root, id, {
          state: 'canceled',
          reason: 'superseded_green',
          canceledBy: null,
          stopRequest: null,
          hold: null,
          timestamps: { ...(job.timestamps || {}), canceled: at },
        });
        appendQueueOwnedMetric(appendMetric, root, id, at, {
          reason: 'queue_owned_superseded_green',
          entries: entries.map((entry) => ({ file: entry.file, test: entry.test })),
        });
        continue;
      }
      if (verdict === 'unknown') {
        appendQueueOwnedMetric(appendMetric, root, id, at, { reason: 'queue_owned_still_red_unknown' });
        continue;
      }
    }
    releaseHoldLocked(root, id, { how: 'target_moved' });
    released += 1;
  }
  return released;
}

function runGitOrNull(cwd, args) {
  try {
    const res = S.runGitRaw(cwd, args);
    return res && res.status === 0 ? res.stdout : null;
  } catch (error) {
    /* expected: a checkout git cannot read answers nothing, and this sweep never releases on a non-answer */
    void error;
    return null;
  }
}

function gitLines(text) {
  return String(text || '').split('\n').map((line) => line.trim()).filter(Boolean);
}

function isLedgerPath(file) {
  return String(file || '').split('/').pop() === 'quarantine.json';
}

// What `tip` would CHANGE relative to `target`: every path it touches since the fork, split into the
// quarantine ledgers and everything else. null when the checkout cannot answer (never evidence).
function fenceTipDelta(cwd, target, tip) {
  const base = runGitOrNull(cwd, ['merge-base', target, tip]);
  if (base === null || !base.trim()) return null;
  const changed = runGitOrNull(cwd, ['diff', '--name-only', base.trim(), tip]);
  if (changed === null) return null;
  const paths = gitLines(changed);
  return {
    paths,
    ledgers: paths.filter(isLedgerPath),
    nonLedger: paths.filter((file) => !isLedgerPath(file)),
  };
}

// Do the job's tip and the target carry the SAME content for the quarantine ledgers the job touches?
// `true`/`false`, or null when git cannot answer (never evidence for retiring a job). This is the
// ledger-content half — "the content at tip equals the target's for those rows" — and the reason
// a job is only retired when NOTHING it would change is still missing from the target: a job that
// would RE-QUARANTINE a row the target has released is NOT a no-op, and is left exactly where it is.
function fenceLedgersMatch(cwd, target, tip, ledgers) {
  if (!Array.isArray(ledgers) || !ledgers.length) return false;
  try {
    const res = S.runGitRaw(cwd, ['diff', '--quiet', tip, target, '--', ...ledgers]);
    if (!res || (res.status !== 0 && res.status !== 1)) return null;
    return res.status === 0;
  } catch (error) {
    /* expected: a diff that cannot run proves nothing — the job is left exactly where it is */
    void error;
    return null;
  }
}

// The terminal patch for a fence hold whose release has already happened: the queue's EXISTING supersede
// record (`superseded-held.js#heldRetirementPatch` — `state: 'canceled'` plus `retiredBy.kind:
// 'superseded'`, and the hold moved into `holdHistory` so a canceled job never still reads as held). Not
// a new state, and not a new shape: spelled here because this module may not require that module back
// (it requires `./queue` at load time — the cycle this file's header forbids).
function fenceSupersedePatch(job, at) {
  const history = Array.isArray(job.holdHistory) ? job.holdHistory : [];
  return {
    state: 'canceled',
    reason: null,
    hold: null,
    holdHistory: [...history, { ...job.hold, released_at: at, how: 'superseded' }],
    retiredBy: { kind: 'superseded', jobId: null, actor: FENCE_SUPERSEDED_ACTOR, at, priorState: job.state },
    timestamps: { ...(job.timestamps || {}), canceled: at },
  };
}

/**
 * The QUARANTINE RELEASE FENCE's automatic release, for every queued job it holds. `deps` mirrors
 * `releaseQueueOwned`'s (all of them the queue's own writers, injected — see the header), plus
 * `refusalForMember`: the ONE refusal rule, which this module does NOT require (see the seam note above)
 * and therefore takes from its caller only, plus `holdPredatesRunnerCode`: the fence's other input (does
 * the CODE that wrote this hold still measure it?), taken the same way. With no such dep this pass
 * re-evaluates NOTHING and returns an empty map — never a silent pass: a hold that is not re-measured
 * simply stands.
 *
 * `deps.precomputed` is the map `measureHeldReleases` took BEFORE the caller's
 * mutex. Given one, this sweep never runs git or the guard at all — it applies the verdict — and a job
 * with no entry was not measured this tick, so it stays held. Given none, it measures here exactly as
 * it did before.
 *
 * @returns {Map<string, 'released'|'superseded'>} what happened, per job id — empty when nothing moved.
 */
function releaseFenceHolds(root, deps = {}) {
  const {
    readQueue, readJob, releaseHoldLocked, finishJobLocked = null, appendMetric = null,
    nowIso = null, revParseOrNull = null, refusalForMember: measure = null,
    releaseGuardAvailable: guardAvailable = null,
    holdPredatesRunnerCode: predatesCode = null,
    precomputed = null,
    target: targetOpt = null,
  } = deps;
  const done = new Map();
  if (typeof readQueue !== 'function' || typeof readJob !== 'function' || typeof releaseHoldLocked !== 'function') return done;
  if (typeof measure !== 'function') return done;
  // The guard's PRESENCE is what says this checkout has a fence at all: the landing runtime pin has no
  // repo-root `bin/`, and there `refusalForMember` answers "clean" because nothing could run. With no
  // guard nothing can be re-measured, and an unmeasurable fence is never evidence for releasing a hold.
  // Asked through the seam (`gate.releaseGuardAvailable`), never by a path join here.
  if (typeof guardAvailable === 'function' && !guardAvailable()) return done;
  const order = readQueue(root);
  const ids = order && Array.isArray(order.order) ? order.order : [];
  const now = () => (typeof nowIso === 'function' ? nowIso() : new Date().toISOString());
  // The fence's CODE input, read per job through the caller's own rule (`runner-code.js#shouldHandOff`,
  // which owns the "both revisions known and different" comparison — never re-derived here). A seam that
  // throws, or one that is not wired at all, answers "cannot tell", and a hold nobody can show predates
  // this runner's code is left standing: never a release on a non-answer.
  const codePredates = (job, cwd) => {
    if (typeof predatesCode !== 'function') return false;
    try {
      return predatesCode(job, cwd) === true;
    } catch (error) {
      /* expected: a seam that cannot read the two revisions is a non-answer, and a non-answer never releases */
      void error;
      return false;
    }
  };
  // V, read HERE rather than through an injected seam: the sweep must not silently stop re-measuring
  // because a caller did not wire one (a hold that is never re-measured is the incident this closes).
  const readV = (cwd) => {
    if (typeof revParseOrNull === 'function') {
      try {
        const sha = revParseOrNull(cwd, VALIDATED_REF);
        if (sha && String(sha).trim()) return String(sha).trim();
      } catch (error) {
        /* expected: a seam that cannot read V falls through to the same git read below */
        void error;
      }
    }
    const out = runGitOrNull(cwd, ['rev-parse', '--verify', '--quiet', VALIDATED_REF]);
    return out && out.trim() ? out.trim() : null;
  };
  for (const id of ids) {
    const job = readJob(root, id);
    if (!job || !job.hold || job.hold.reason !== HOLD_REASON_QUARANTINE_RELEASE) continue;
    const target = targetOpt || job.target || 'main';
    const named = job.hold.quarantineRelease && Array.isArray(job.hold.quarantineRelease.entries)
      ? job.hold.quarantineRelease.entries
      : [];
    // The PRE-MEASURED arm. With a map in hand this sweep runs no git and no guard — the verdict
    // was taken before the mutex. A job with no entry was NOT measured this tick (its tip, V, target sha
    // or day moved, or it was not held when the pass read the queue), and a non-answer never releases:
    // it stays held and the next tick measures it. `guarded` is what the pass answered where it took the
    // arm-(2)/(3) fall-through; for an entry it resolved by arm (1) it is `hold`, because the pass did
    // NOT take arm (2) for that job (that is the guard call this split exists to avoid) and an answer the
    // pass did not take is never a release. So an applier with no `finishJobLocked` holds an arm-(1)
    // entry rather than reaching the legacy fall-through — the safe direction, and unreachable in
    // production, whose factory always has `finishJobLocked`.
    if (precomputed instanceof Map) {
      // The map is consulted FIRST, for an empty hold as much as a named one: an empty release is only
      // released by a tick that actually measured it (`measureFenceHold` files its entry), so a pass
      // that could not measure leaks no release — the same gate the in-lock sweep keeps.
      const entry = precomputed.get(fenceHoldKey(id, job));
      const disposition = !entry ? 'hold'
        : (entry.disposition === 'supersede' && typeof finishJobLocked !== 'function' ? entry.guarded : entry.disposition);
      if (disposition === 'supersede') {
        finishJobLocked(root, id, fenceSupersedePatch(job, now()));
        appendQueueOwnedMetric(appendMetric, root, id, now(), { reason: 'fence_superseded', entries: entry.entries });
        done.set(id, 'superseded');
      } else if (disposition === 'release') {
        // The same `how` and the same two metric reasons the in-lock arms write, discriminated the same
        // way the sweep discriminates them: by whether the hold NAMES rows (arm (3)), not by what arm (1)
        // found.
        releaseHoldLocked(root, id, { how: FENCE_RELEASED_HOW });
        appendQueueOwnedMetric(appendMetric, root, id, now(), {
          reason: named.length ? 'fence_released_hold' : 'fence_released_empty_hold', how: FENCE_RELEASED_HOW });
        done.set(id, 'released');
      }
      continue;
    }
    const cwd = jobWorktree(job);
    if (!cwd) continue; // cannot re-measure in this checkout -> the hold stands
    // (1) The release has already happened elsewhere: retire the job rather than release it and draw a
    //     no-op commit. Two conditions, both required: the job changes NOTHING outside the quarantine
    //     ledgers (a job with real work is never closed), and the ledgers it
    //     does touch already carry the target's own content (so nothing it would change is still
    //     missing). Looked at FIRST, because it is the strongest disposition: it is only ever true of a
    //     job that is provably nothing-but-a-no-op, whatever the fence would say about its range.
    const delta = fenceTipDelta(cwd, target, job.tip);
    if (delta && delta.ledgers.length && !delta.nonLedger.length
      && fenceLedgersMatch(cwd, target, job.tip, delta.ledgers) === true
      && typeof finishJobLocked === 'function') {
      finishJobLocked(root, id, fenceSupersedePatch(job, now()));
      appendQueueOwnedMetric(appendMetric, root, id, now(), { reason: 'fence_superseded', entries: delta.ledgers });
      done.set(id, 'superseded');
      continue;
    }
    // (2) Re-measure the refusal, but only when the CLAIM it records may be stale: V moved (the hold
    //     names an older V), or the CODE that wrote the hold is not this runner's (the
    //     guard is loaded lazily, so a fix to it moves the verdict with V standing still). `v` is still
    //     required: a checkout that cannot read V cannot measure this fence at all, and an unmeasurable
    //     fence is never evidence for releasing a hold.
    if (named.length) {
      const v = readV(cwd);
      const heldV = job.hold.quarantineRelease ? job.hold.quarantineRelease.v : null;
      if (v && (v !== heldV || codePredates(job, cwd))) {
        const refusal = measure({ cwd, target, tip: job.tip });
        if (refusal && !refusal.reason && !refusal.unmeasured) {
          releaseHoldLocked(root, id, { how: FENCE_RELEASED_HOW });
          appendQueueOwnedMetric(appendMetric, root, id, now(), { reason: 'fence_released_hold', how: FENCE_RELEASED_HOW });
          done.set(id, 'released');
          continue;
        }
      }
      continue;
    }
    // (3) NEVER HOLD AN EMPTY RELEASE: an unnamed hold has nothing to wait for and no way to be cleared
    //     (see `refuseUnvalidated`) — release it, so it is re-measured on the next drain with a hold that
    //     names its rows if the fence still refuses. Empty entry lists are only written by older
    //     holds: every arm of a refusal names its rows now.
    releaseHoldLocked(root, id, { how: FENCE_RELEASED_HOW });
    appendQueueOwnedMetric(appendMetric, root, id, now(), { reason: 'fence_released_empty_hold', how: FENCE_RELEASED_HOW });
    done.set(id, 'released');
  }
  return done;
}

// The revert-pending hold's automatic release (`deps` mirrors `releaseFenceHolds`', plus the ONE rule from
// the caller's seam). A hold is re-measured only when the target head has MOVED past the tip it recorded
// (`hold.revertPending.targetTip`; an unrecorded or unknown tip re-measures every pass) and is released
// (`how: 'relanded'`) the moment the rule no longer refuses — an unmeasurable hold stands. Returns the
// ids released, in queue order.
function releaseRevertPendingHolds(root, deps = {}) {
  const {
    readQueue, readJob, listJobs, releaseHoldLocked, appendMetric = null, nowIso = null,
    revertPendingFor: measure = null, precomputed = null, targetTip = null,
  } = deps;
  const released = [];
  if (typeof readQueue !== 'function' || typeof readJob !== 'function' || typeof releaseHoldLocked !== 'function' || typeof measure !== 'function') return released;
  const order = readQueue(root);
  const ids = order && Array.isArray(order.order) ? order.order : [];
  let jobs = [];
  try {
    jobs = typeof listJobs === 'function' ? listJobs(root) : [];
    if (!Array.isArray(jobs)) jobs = [];
  } catch (error) {
    /* REPORT: an unreadable job store means no re-measure — the hold stands */
    void error;
    jobs = [];
  }
  const now = () => (typeof nowIso === 'function' ? nowIso() : new Date().toISOString());
  for (const id of ids) {
    const job = readJob(root, id);
    if (!job || !job.hold || job.hold.reason !== HOLD_REASON_REVERT_PENDING) continue;
    const held = job.hold.revertPending && typeof job.hold.revertPending === 'object' ? job.hold.revertPending : {};
    // Cheap gate: while the target head stands where the hold was measured, the answer cannot change.
    if (targetTip && held.targetTip && targetTip === held.targetTip) continue;
    // The PRE-MEASURED arm — the same measure/apply split as `releaseFenceHolds`. No `merge-tree`
    // runs here when the pass already took the rule's verdict; an unmeasured job (no entry) stays held.
    if (precomputed instanceof Map) {
      const entry = precomputed.get(tipHoldKey(id, job, targetTip));
      if (!entry || entry.disposition !== 'release') continue;
      releaseHoldLocked(root, id, { how: REVERT_RELEASED_HOW });
      appendQueueOwnedMetric(appendMetric, root, id, now(), { reason: 'revert_pending_released', how: REVERT_RELEASED_HOW });
      released.push(id);
      continue;
    }
    const cwd = jobWorktree(job);
    if (!cwd) continue; // cannot re-measure in this checkout -> the hold stands
    const target = job.target || 'main';
    let verdict;
    try {
      verdict = measure({ cwd, target, job, jobs });
    } catch (error) {
      /* expected: an unmeasurable hold is not evidence for releasing it — the hold stands */
      void error;
      continue;
    }
    if (verdict && verdict.hold) continue;
    releaseHoldLocked(root, id, { how: REVERT_RELEASED_HOW });
    appendQueueOwnedMetric(appendMetric, root, id, now(), { reason: 'revert_pending_released', how: REVERT_RELEASED_HOW });
    released.push(id);
  }
  return released;
}

// ── MEASURE OUTSIDE THE LOCK ────────────
//
// INCIDENT (integrator runner logs). `takeNextBatch` ran all four automatic releases INSIDE
// `state.withMutex(<landing>/.mutex)`, and `land submit` waits 10 s for that SAME mutex: a hold longer
// than that fails every concurrent submit with `mutex_timeout`. A read-only copy of a production
// landing state showed the take spending most of its time inside `refusalForMember` —
// `tools/quarantine-release-guard.js
// #checkQuarantineReleaseRange`, a per-commit walk with a pickaxe per removed row — over a handful of
// calls. That verdict is a function of (range, V, code, day): it is not a
// function of the queue, and it does not need the lock.
//
// THE SPLIT. `measureHeldReleases` runs BEFORE the mutex, on a lock-free read of the queue, and files
// each held job's disposition under a key naming every input that can change the answer. The sweeps
// below then only APPLY it: handed a map, an arm never runs the guard, a `merge-tree` or a metrics
// scan. A job whose key is missing — a tip, V, target tip or day that moved between the two halves, or
// a job that was not held when the pass read the queue — is NOT MEASURED this tick: it stays held (a
// non-answer never releases) and the next tick measures it again. Writes stay inside the lock, exactly
// as before; only the read-only decision moves out.
//
// WHY MODULE STATE AND NOT A NEW ARGUMENT. The take reaches these sweeps through the queue facade's
// injected arrow, whose signature is `(root, targetTip)` — a third argument would be dropped there
// (`queue/init/01.js:184`). The map therefore travels through this module's own state, consumed ONCE
// per take by `releaseQueueOwnedHoldsLocked`. A caller that never went through `measureHeldReleases`
// (a focused test driving these functions directly, a tool that never configures the late-bound seams)
// finds nothing pending and behaves exactly as it did before this change.
const MEASURE_MEMO = new Map();
let PENDING_MEASUREMENT = null;
// The queue's own `listJobs`, remembered by the factory below: the revert rule needs the whole job
// store (it looks for the landed revert among jobs that are no longer queued), and the take has no
// reader of its own — this is the factory's, which is already the ONE the in-lock sweep uses.
let FACTORY_LIST_JOBS = null;

// The key a fence hold's measurement is filed under. Every part is READ OFF THE JOB RECORD, so looking
// a job up costs no git at all; the V the hold NAMES is the invalidation key the sweep already used
// (`v !== heldV` forces a re-measure), extended with the tip so a re-tip can never reuse an answer
// about a different commit.
function fenceHoldKey(id, job) {
  const named = job && job.hold && job.hold.quarantineRelease ? job.hold.quarantineRelease : null;
  const v = named && typeof named.v === 'string' ? named.v : '';
  return `${id}@${job.tip}@${v}`;
}

// The key a TIP-KEYED hold's measurement is filed under — `revert_pending` and the queue-owned
// `gate_failed` retry, both of which are about the tip the job landed or failed against.
function tipHoldKey(id, job, targetTip) {
  return `${id}@${job.tip}@${typeof targetTip === 'string' ? targetTip : ''}`;
}

// V (`refs/landing/validated/main`), read through the caller's seam when it has one and by git
// otherwise — the same two steps the sweep used inline, hoisted so the measure half and the apply half
// cannot drift on how V is read.
function readValidated(cwd, seam) {
  if (typeof seam === 'function') {
    try {
      const sha = seam(cwd, VALIDATED_REF);
      if (sha && String(sha).trim()) return String(sha).trim();
    } catch (error) {
      /* expected: a seam that cannot read V falls through to the same git read below */
      void error;
    }
  }
  const out = runGitOrNull(cwd, ['rev-parse', '--verify', '--quiet', VALIDATED_REF]);
  return out && out.trim() ? out.trim() : null;
}

// The target branch's own sha: the second immutable input the fence's arm (1) reads (`fenceTipDelta`
// diffs `tip` against that ref). A checkout that cannot name it answers null, the memo then never
// matches, and the page is re-measured rather than reused.
function readTargetSha(cwd, target) {
  for (const ref of [`refs/heads/${target}`, target]) {
    const out = runGitOrNull(cwd, ['rev-parse', '--verify', '--quiet', ref]);
    if (out && out.trim()) return out.trim();
  }
  return null;
}

// The fence's CODE input, through the caller's own rule (`runner-code.js#shouldHandOff`, which owns the
// "both revisions known and different" comparison). A seam that throws, or none at all, is "cannot
// tell", and a hold nobody can show predates this runner's code is left standing.
function predatesRunnerCode(job, cwd, seam) {
  if (typeof seam !== 'function') return false;
  try {
    return seam(job, cwd) === true;
  } catch (error) {
    /* expected: a seam that cannot read the two revisions is a non-answer, and a non-answer never releases */
    void error;
    return false;
  }
}

function memoHit(entry, atV, atTarget, atDay) {
  return Boolean(entry) && entry.atV === atV && entry.atTarget === atTarget && entry.atDay === atDay;
}

// One fence-held job's `{ disposition, guarded }`, computed with NO lock held. The arms keep
// `releaseFenceHolds`' own order — (1) the release already happened elsewhere, (2) the hold is a stale
// CLAIM (V moved, or the code that wrote it is not this runner's), (3) an empty release is never held —
// so every job gets an entry and the pre-measured arm resolves it with no git at all:
//
//   disposition  what the sweep does when its factory HAS `finishJobLocked` (arm (1) may supersede);
//   guarded      what it does when it has none: the arm-(2)/(3) fall-through where the pass took it —
//                for a NAMED hold, arm (2): `release` only on a clean refusal, `hold` on a refusal or a
//                non-answer; for an EMPTY hold, arm (3): `release`, the one disposition an empty release
//                may reach, and the reason `measureFenceHold` files an entry for it rather than leaving
//                it unmeasured. An entry arm (1) resolved keeps the initial `hold`: the pass did not run
//                arm (2) for it, and an answer the pass did not take is never a release.
//
// The empty case is measured HERE (outside the lock) rather than skipped, because arm (1) can fire for
// it too: a job whose diff touches only ledgers is superseded whether or not its hold names rows.
// One `(checkout, revision the hold recorded)` group's "the code that wrote this hold is not this
// runner's" answer, taken ONCE per pass (`ctx.claimStale`) and shared by every hold in the group — see
// the note in `measureFenceHold`. `predatesCode` is the caller's seam and never throws.
function claimStaleFor(ctx, job, cwd) {
  const group = `${cwd}\u0000${job.runnerCodeRev || ''}`;
  if (ctx.claimStale.has(group)) return ctx.claimStale.get(group);
  const stale = ctx.predatesCode(job, cwd) === true;
  ctx.claimStale.set(group, stale);
  return stale;
}

function measureFenceHold(id, job, ctx) {
  const { map, guardAvailable, measure, predatesCode, readV, readTarget, day } = ctx;
  if (typeof measure !== 'function') return;
  if (typeof guardAvailable === 'function' && !guardAvailable()) return;
  const named = job.hold.quarantineRelease && Array.isArray(job.hold.quarantineRelease.entries)
    ? job.hold.quarantineRelease.entries
    : [];
  const key = fenceHoldKey(id, job);
  const cached = MEASURE_MEMO.get(key);
  // The checkout is remembered WITH the entry, so a memo hit costs no `rev-parse --git-dir` either.
  const cwd = cached && cached.cwd ? cached.cwd : jobWorktree(job);
  if (!cwd) return; // cannot re-measure in this checkout -> the hold stands
  const target = job.target || 'main';
  // Arm (2) is the only arm V feeds; an empty hold must not pay for a read it cannot use.
  const v = named.length ? readV(cwd) : null;
  if (named.length && !v) return; // a checkout that cannot read V cannot measure this fence at all
  const atTarget = readTarget(cwd, target);
  // The claim is STALE when V moved (already inside the key) or when the code that wrote the hold is not
  // this runner's — the one input the key cannot carry, and the reason the legacy sweep re-measures with
  // V standing still (a fix to the lazily-loaded guard moves the verdict). It is therefore
  // asked BEFORE the memo and defuses it: a memo page taken before a code change must never hide it.
  // Asked only for a NAMED hold, and only through the caller's seam — the same short-circuit the in-lock
  // arm uses (`v !== heldV || codePredates`).
  //
  // The answer is a function of (checkout, the revision the hold recorded) and NOT of the job, so it is
  // taken ONCE PER PASS PER GROUP (`claimStale` in `ctx`) rather than once a job: the probe is a handful
  // of `git rev-parse` calls (`runner-code.js#landingCodeRevision`), and a queue of N holds written by
  // one runner must not pay for it N times a tick. Sharing a group's answer can only ever SUPPRESS a
  // re-measure, so the group's first answer is taken to be every member's: a `true` (the revision moved)
  // sends every member back through the arms below in the same pass, and a `false` leaves a member's page
  // standing only where the pass that followed the last revision change already refreshed it.
  const claimStale = named.length > 0 && claimStaleFor(ctx, job, cwd);
  if (!claimStale && memoHit(cached, v, atTarget, day)) { map.set(key, cached); return; }
  const entry = { key, cwd, atV: v, atTarget, atDay: day, disposition: 'hold', guarded: 'hold', entries: [] };
  // Arm (3), first: an unnamed hold has nothing to wait for and no way to be cleared.
  if (!named.length) entry.guarded = 'release';
  const delta = fenceTipDelta(cwd, target, job.tip);
  if (delta && delta.ledgers.length && !delta.nonLedger.length
    && fenceLedgersMatch(cwd, target, job.tip, delta.ledgers) === true) {
    entry.disposition = 'supersede';
    entry.entries = delta.ledgers;
  } else if (!named.length) {
    entry.disposition = 'release';
  } else {
    const heldV = job.hold.quarantineRelease ? job.hold.quarantineRelease.v : null;
    if (v !== heldV || claimStale) {
      const refusal = measure({ cwd, target, tip: job.tip });
      entry.guarded = refusal && !refusal.reason && !refusal.unmeasured ? 'release' : 'hold';
    }
    entry.disposition = entry.guarded;
  }
  MEASURE_MEMO.set(key, entry);
  map.set(key, entry);
}

// One `revert_pending` job's disposition. The cheap gate stays exactly where it was: while the target
// head stands where the hold was measured the answer cannot change, so nothing is measured at all.
function measureRevertHold(id, job, ctx) {
  const { map, measure, jobs, targetTip, day } = ctx;
  const held = job.hold.revertPending && typeof job.hold.revertPending === 'object' ? job.hold.revertPending : {};
  if (targetTip && held.targetTip && targetTip === held.targetTip) return;
  const key = tipHoldKey(id, job, targetTip);
  const cached = MEASURE_MEMO.get(key);
  const cwd = cached && cached.cwd ? cached.cwd : jobWorktree(job);
  if (!cwd) return;
  if (cached && memoHit(cached, targetTip ?? null, cached.atTarget, day)) { map.set(key, cached); return; }
  let verdict;
  try {
    verdict = measure({ cwd, target: job.target || 'main', job, jobs });
  } catch (error) {
    /* expected: an unmeasurable hold is not evidence for releasing it — the hold stands, unmeasured */
    void error;
    return;
  }
  const entry = { key, cwd, atV: targetTip ?? null, atTarget: null, atDay: day, disposition: verdict && verdict.hold ? 'hold' : 'release' };
  MEASURE_MEMO.set(key, entry);
  map.set(key, entry);
}

// One queue-owned `gate_failed` job's disposition (the release rule's `stillRed`). Asked for EXACTLY the
// jobs `releaseQueueOwned` asks about — the same three gates, in the same order (queue-owned, not a
// retry of this tip, a hold that NAMES entries) — so no job the sweep skips pays for a read here.
// `cancel` is the rule's terminal patch, `hold` its `unknown`, `release` its target move.
function measureQueueOwnedHold(job, ctx) {
  const { root, map, measure, targetTip, day } = ctx;
  if (!queueOwned.isQueueOwned(job)) return;
  if (queueOwned.queueOwnedRetryOf(job).tips.includes(targetTip)) return;
  const entries = queueOwnedQuarantineEntries(job);
  if (!entries.length || typeof measure !== 'function') return;
  const key = tipHoldKey(job.id, job, targetTip);
  const cached = MEASURE_MEMO.get(key);
  if (memoHit(cached, targetTip ?? null, null, day)) { map.set(key, cached); return; }
  let verdict;
  try {
    verdict = measure(root, job);
  } catch (error) {
    /* expected: unreadable evidence is never a green landing — the hold stands, unmeasured */
    void error;
    return;
  }
  const entry = { key, cwd: null, atV: targetTip ?? null, atTarget: null, atDay: day,
    disposition: verdict === 'green' ? 'cancel' : (verdict === 'unknown' ? 'hold' : 'release') };
  MEASURE_MEMO.set(key, entry);
  map.set(key, entry);
}

/**
 * The MEASURE half of the automatic releases, for the caller to run BEFORE it takes the mutex. Reads
 * the queue lock-free and returns `{ map, fence, revert, queueOwned }`: the verdicts, and which of the
 * three reasons they cover. The map is keyed by `fenceHoldKey` / `tipHoldKey` (see above); a reason
 * whose seam is unwired is NOT covered, and the caller then leaves that sweep exactly as it was.
 *
 * Nothing here writes, and nothing here takes the mutex. Returns `null` — "cannot measure" — when the
 * caller gave it no queue readers, or when no seam at all is wired (a bare test, a tool): with nothing
 * wired this pass can decide nothing, and a map that decided nothing must never reach the sweeps, which
 * would then hold every job instead of measuring it in the lock as they did before this change.
 *
 * The verdicts are the ones the in-lock sweeps reach, because the arms are the same arms read from the
 * same readers; what changes is WHERE they run, and that an answer is re-used while its inputs stand
 * still.
 */
function measureHeldReleases(root, deps = {}) {
  const {
    readQueue, readJob, listJobs = null, nowIso = null, targetTip = null, revParseOrNull = null,
  } = deps;
  if (typeof readQueue !== 'function' || typeof readJob !== 'function') return null;
  // An EXPLICIT dep wins (that is how a focused test injects a stub); an absent one falls through to the
  // late-bound seam the runner configures once at boot (`batch-runner/init/01.js`).
  const pick = (explicit, name) => (typeof explicit === 'function' ? explicit : queueOwned.queueOwnedSeam(undefined, name));
  const fenceSeam = pick(deps.refusalForMember, 'refusalForMember');
  const guardSeam = pick(deps.releaseGuardAvailable, 'releaseGuardAvailable');
  const codeSeam = pick(deps.holdPredatesRunnerCode, 'holdPredatesRunnerCode');
  const revertSeam = pick(deps.revertPendingFor, 'revertPendingFor');
  const redSeam = pick(deps.stillRed, 'stillRed');
  if (typeof fenceSeam !== 'function' && typeof revertSeam !== 'function' && typeof redSeam !== 'function') {
    PENDING_MEASUREMENT = null;
    return null;
  }
  const order = readQueue(root);
  const ids = order && Array.isArray(order.order) ? order.order : [];
  const stamp = typeof nowIso === 'function' ? nowIso() : new Date().toISOString();
  const day = String(stamp).slice(0, 10);
  // The revert rule reads the WHOLE job store (it looks for the landed revert among jobs that are no
  // longer queued), so it is covered only when a `listJobs` reader exists. With none, the rule is left
  // UNCOVERED rather than run against an empty store — `revertPendingFor` with no jobs list answers "not
  // held", and a rule that cannot see its evidence must never be the reason a hold is released.
  const jobsReader = typeof listJobs === 'function' ? listJobs : FACTORY_LIST_JOBS;
  let jobs = null;
  if (typeof jobsReader === 'function') {
    try {
      jobs = jobsReader(root);
      if (!Array.isArray(jobs)) jobs = null;
    } catch (error) {
      /* REPORT: an unreadable job store leaves the revert rule uncovered — it produces no entry, and a
         hold with no entry stands, which is the safe direction for a rule this pass cannot see through */
      void error;
      jobs = null;
    }
  }
  const vByCwd = new Map();
  const targetByKey = new Map();
  const map = new Map();
  const ctx = {
    root, map, jobs, targetTip, day, guardAvailable: guardSeam, measure: fenceSeam,
    predatesCode: (job, cwd) => predatesRunnerCode(job, cwd, codeSeam),
    claimStale: new Map(),
    readV: (cwd) => {
      if (!vByCwd.has(cwd)) vByCwd.set(cwd, readValidated(cwd, revParseOrNull));
      return vByCwd.get(cwd);
    },
    readTarget: (cwd, target) => {
      const at = `${cwd}|${target}`;
      if (!targetByKey.has(at)) targetByKey.set(at, readTargetSha(cwd, target));
      return targetByKey.get(at);
    },
  };
  const seen = new Set();
  for (const id of ids) {
    const job = readJob(root, id);
    if (!job || !job.hold) continue;
    const reason = job.hold.reason;
    if (reason === HOLD_REASON_QUARANTINE_RELEASE) measureFenceHold(id, job, ctx);
    else if (reason === HOLD_REASON_REVERT_PENDING && Array.isArray(jobs)) measureRevertHold(id, job, { ...ctx, measure: revertSeam });
    else if (reason === 'gate_failed' && typeof redSeam === 'function') measureQueueOwnedHold(job, { ...ctx, measure: redSeam });
    else continue;
    seen.add(id);
  }
  // Bound the memo to what this pass saw: a re-tip or a release must not leave a page behind for a job
  // that is no longer there, and an unbounded map is a leak on a long-lived runner.
  for (const key of [...MEASURE_MEMO.keys()]) {
    if (!seen.has(key.slice(0, key.indexOf('@')))) MEASURE_MEMO.delete(key);
  }
  PENDING_MEASUREMENT = {
    root,
    targetTip: targetTip ?? null,
    map,
    fence: typeof fenceSeam === 'function',
    revert: typeof revertSeam === 'function' && Array.isArray(jobs),
    queueOwned: typeof redSeam === 'function',
  };
  return PENDING_MEASUREMENT;
}

// The APPLY half's read of the handoff above: what `measureHeldReleases` filed for THIS root and THIS
// target tip, consumed ONCE so a later caller can never read a page it did not ask for. `null` means
// "nothing was measured this tick", and every sweep then keeps its own original behaviour.
function consumePendingMeasurement(root, targetTip) {
  const pending = PENDING_MEASUREMENT;
  if (!pending || pending.root !== root || pending.targetTip !== (targetTip ?? null)) return null;
  PENDING_MEASUREMENT = null;
  return pending;
}

// The map a sweep may use for ONE reason, or null when this tick did not cover that reason — in which
// case the sweep measures in the lock, exactly as it did before this change.
function pendingMapFor(pending, facet) {
  return pending && pending[facet] ? pending.map : null;
}
// The worktree a job's OWN refs and tree can be read in — the submitter's checkout when it still exists, else the repo's own directory — or null when neither can be read. Read-only, and never a guess: a hold
// is released only on an answer this checkout can actually produce.
function jobWorktree(job) {
  const candidates = [];
  const submitted = job && job.submittedBy && typeof job.submittedBy.cwd === 'string' ? job.submittedBy.cwd : '';
  if (submitted) candidates.push(submitted);
  if (job && typeof job.repo === 'string' && job.repo) candidates.push(path.dirname(job.repo));
  for (const dir of candidates) {
    if (!dir) continue; // a vanished directory fails the git probe below, which answers null
    // `git rev-parse --show-toplevel` fails on a bare or `.git` path; `--git-dir` succeeding is enough.
    if (runGitOrNull(dir, ['rev-parse', '--git-dir']) !== null) return dir;
  }
  return null;
}

function positionInOrder(order, id) {
  const index = Array.isArray(order) ? order.indexOf(id) : -1;
  return index === -1 ? '?' : index + 1;
}

// A hold is `conflict` (the job cannot merge as it stands) or `gate_failed` (the batch gate failed on
// files attributed to this member). Both are the SUBMITTER's to fix — that is the whole test for
// whether a hold is right at all (the exclusion list: sync jobs, inconclusive gates, base_broken,
// ambiguous bisects are NOT).
//
// A notice nobody on THIS box can receive is never written as a local attention row. A job
// whose submitter session lives on another box (a forwarded job — `noticeTargetIsLocal`) returns
// `null` here, exactly as a job with no submitter session does; the hold itself is still written, and
// the escalation it requests (`holdJobLocked` below) is what reaches a recipient that exists.
//
// `selfBoxIds` is the CTM sweep's OWN fact — this machine's box ids — passed through to
// `noticeTargetIsLocal` so a job forwarded from this machine's own mirror is not refused here. The
// holder never passes it (the landing runner has no session map); the sweep raises the rebuilt notice
// (`holdNoticeOf` below) with it.
function buildHoldAttention(job, id, { reason, target, pos, paths, base, failing, log, rerun, trustDir = null, quarantineRelease = null, revertPending = null, selfBoxIds = null, remote = null, causeExtra = null }) {
  const session = queueOwned.sessionOf(job);
  if (!session) return null;
  if (!queueOwned.noticeTargetIsLocal(job, selfBoxIds)) return null;
  const { detail, next_step } = queueOwned.holdText({ reason, id, branch: job.branch, pos, target, paths, base, failing, log, rerun, trustDir, quarantineRelease, revertPending });
  // A hold that lives on the INTEGRATOR — the mirror's `forwarded.remoteHold` — names
  // the integrator and its job id in the same sentence every other hold uses, so the mirror's notice
  // carries "where my work is HELD", not merely "HELD". Absent (`null`) for every holder-built notice,
  // so a local hold's text is byte-identical to what it was.
  const remoteSuffix = remote
    ? ` Held on integrator ${remote.integrator || 'another box'}${remote.integratorJobId ? ` as job ${remote.integratorJobId}` : ''}.`
    : '';
  return S.attentionLib.buildAttention({
    session,
    source: 'landing',
    item: id,
    reason,
    // The cause is what makes the id DETERMINISTIC: the same tip conflicting on the same paths against
    // the same base is the same hold, so a sweep running every few seconds delivers one notice.
    // `causeExtra` folds in the integrator revision for a remote hold, so a NEW hold on the
    // integrator (a moved base) yields a new id and re-notifies, while a repeat sweep does not.
    cause: `${job.tip}|${base || ''}|${paths.join(',')}${causeExtra ? `|${causeExtra}` : ''}`,
    detail: `${detail}${remoteSuffix}`,
    next_step,
    continues_when: CONTINUES_WHEN,
  });
}

// Rebuild the notice a HOLD requests, from the hold's own record, so a raiser that
// knows the box-id fact can deliver it to a session the holder refused to address. It is the same
// builder the holder uses (`buildHoldAttention`), fed from the fields `holdJobLocked` wrote, so the
// text and the deterministic id are exactly what a natively-local hold of this shape carries — a
// re-raise can never become a second notice.
//
// `pos` is the caller's (`lib/program/attention-sweeps.js` reads it from `queue.json`; `'?'` when it
// cannot, the same fallback `positionInOrder` uses). `rerun` is the hold's own wake paragraph
// (`job.attributed.wake`, written by `ejectMembers`), because `holdJobLocked` keeps it on the JOB
// rather than on the hold.
function holdNoticeOf(job, { selfBoxIds = null, pos = '?' } = {}) {
  const hold = job && job.hold && typeof job.hold === 'object' ? job.hold : null;
  if (!hold || !hold.reason) return null;
  const evidence = job && job.attributed && typeof job.attributed === 'object' ? job.attributed : null;
  return buildHoldAttention(job, job.id, {
    reason: hold.reason,
    target: job.target || 'main',
    pos,
    paths: Array.isArray(hold.paths) ? hold.paths : [],
    base: hold.base || null,
    failing: Array.isArray(hold.failing) ? hold.failing : [],
    log: hold.log || null,
    rerun: evidence && typeof evidence.wake === 'string' && evidence.wake.trim() ? evidence.wake : null,
    trustDir: hold.trustDir || null,
    quarantineRelease: hold.quarantineRelease || null,
    revertPending: hold.revertPending || null,
    selfBoxIds,
  });
}

// The notice a MIRROR raises for its OWN job whose work is HELD on the integrator —
// `forwarded.remoteHold`, written by `lib/landing/forward.js#syncForwardedOnce` through
// `remoteHoldCarry` above. The holder on the integrator refused to address this session (`escalate.why:
// 'submitter_not_local'` — the incident), so nothing else ever tells the submitter; this is that one
// tell, raised by the MIRROR's sweep, which is the box that DOES own the session.
//
// Same builder and therefore the same attention SHAPE as `holdNoticeOf` — no parallel format — fed
// from the integrator's carried record, with the integrator's identity folded into the text and its
// revision (`integratorRev`, a new base/reason) into the deterministic id, so a repeat sweep re-raises
// the SAME id and a NEW hold notifies again.
//
// THE YIELD: when the integrator is one of THIS machine's own boxes, its own sweep already
// raises this hold's notice locally (same machine, different checkout) — `selfBoxIds`
// says so and this returns `null`, so the submitter gets exactly one notice, never two. On the
// incident's topology (two boxes) the integrator's `noticeTargetIsLocal` refuses and only this raiser
// fires, which is also exactly one.
function remoteHoldNoticeOf(job, { selfBoxIds = null, pos = '?' } = {}) {
  const forwarded = job && job.forwarded && typeof job.forwarded === 'object' ? job.forwarded : null;
  const hold = forwarded && forwarded.remoteHold && typeof forwarded.remoteHold === 'object' ? forwarded.remoteHold : null;
  if (!hold || !hold.reason) return null;
  const integrator = typeof forwarded.integrator === 'string' ? forwarded.integrator.trim() : '';
  // `selfBoxIds` is a Set at the holder and an ARRAY at the sweep (`attention-sweeps.js#selfBoxIdsNow`);
  // the same two shapes `noticeTargetIsLocal` accepts, so the yield agrees with the raiser it defers to.
  const owned = !integrator || !selfBoxIds ? false
    : (typeof selfBoxIds.has === 'function' ? selfBoxIds.has(integrator) : (Array.isArray(selfBoxIds) && selfBoxIds.includes(integrator)));
  if (owned) return null; // the integrator's own sweep owns this notice
  return buildHoldAttention(job, job.id, {
    reason: hold.reason,
    target: job.target || 'main',
    pos,
    paths: Array.isArray(hold.paths) ? hold.paths : [],
    base: hold.base || null,
    failing: Array.isArray(hold.failing) ? hold.failing : [],
    log: hold.log || null,
    remote: { integrator: integrator || null, integratorJobId: forwarded.integratorJobId || null },
    // The integrator's revision is the hold's identity on the far side: a re-hold at a new revision
    // (moved base, new reason) is a new notice; the same revision is the same one.
    causeExtra: typeof forwarded.integratorRev === 'string' && forwarded.integratorRev ? forwarded.integratorRev : null,
    selfBoxIds,
  });
}

// `deps` is the queue facade, injected once by `queue.js` (see the header). `finishJob` and
// `updateJob` are here because the singleton conflict verdict and the preview sweep are queue writers
// that moved out of `bin/land.js` (which is at its file-size ceiling).
function createQueueHolds(deps) {
  const {
    readJob, readQueue, writeJob, writeQueue, listJobs, updateJob, appendMetric, finishJob,
    withMutex, nowIso, TERMINAL_STATES,
    // The optional seams the queue-owned retry and the release-fence sweep take (all ABSENT in
    // production — a caller injects one only to drive a case, overriding the late-bound seam), plus the
    // terminal write the release rule's cancel needs.
    revParseOrNull = null,
    writeFixRequest, stillRed, refusalForMember, releaseGuardAvailable, revertPendingFor, holdPredatesRunnerCode,
    finishJobLocked = null,
  } = deps;
  FACTORY_LIST_JOBS = typeof listJobs === 'function' ? listJobs : null; // The in-lock sweep's ONE reader, for measureHeldReleases
  // The sync + NON-BLOCKING writers, bound by `state.mutexHoldWriters` (this factory stays in budget).
  const locked = { holdJob: holdJobLocked, releaseHold: releaseHoldLocked, markHoldEscalated: markHoldEscalatedLocked, parkConflictHold: parkConflictHoldLocked, releaseTrustHolds: releaseTrustHoldsLocked, releaseQueueOwnedHolds: releaseQueueOwnedHoldsLocked };
  const { holdJob, holdJobAsync, releaseHold, releaseHoldAsync, markHoldEscalated, markHoldEscalatedAsync, parkConflictHold, parkConflictHoldAsync, releaseTrustHolds, releaseQueueOwnedHolds } = S.mutexHoldWriters({ withMutex, withMutexAsync: typeof deps.withMutexAsync === 'function' ? deps.withMutexAsync : withMutex, locked });

  // The transition row the requeue paths hand-wrote before this change, factored so every
  // holder writes the same shape (`contract` 1 = a transition row, never an `event` row).
  function appendTransition(root, { jobId, from, to, reason }) {
    return appendMetric(root, {
      contract: 1,
      jobId,
      from,
      to,
      at: nowIso(),
      seconds: null,
      gateSeconds: null,
      reason,
    });
  }

  // The queue-owned retry ledger for the hold `holdJobLocked` is about to write (see the
  // module-level `queueOwnedRetryFor`). The `report` seam is the metric the unwired writer logs to.
  // The writer is resolved at CALL time, so the late-bound seam set after this factory was built
  // (production, `queue-owned-policy.js`) is the one used.
  // `fixRequest` is the caller's verdict that the ONE `fix_forward` request is due.
  function queueOwnedRetryForHold(root, job, id, failing, explicitTip, fixRequest) {
    return queueOwned.queueOwnedRetryFor(root, job, id, failing, explicitTip, {
      revParseOrNull, writeFixRequest: queueOwned.queueOwnedSeam(writeFixRequest, 'writeFixRequest'), appendMetric, nowIso, fixRequest,
    });
  }

  // Hold a QUEUED job in place. The job keeps `state: 'queued'`, keeps its id (and therefore its
  // position — the sort key is id plus priority), and loses only `timestamps.started`, because the run
  // it was in is over.
  //
  // `evidence` is the terminal record's `attributed` object (`ejectMembers`), kept on the HOLD for the
  // same reason it is kept on a `failed` job: a reader must be able to see WHICH batch named WHICH
  // files, and the wake paragraph with the exact rerun command, without opening the gate log. The hold
  // is not terminal, so it is evidence on a live job — nothing reads it as a verdict.
  //
  // Idempotent per attention id: a second hold from the same (tip, base, paths) writes nothing at all,
  // which is what lets the preview sweep call this on every pass.
  //
  // `targetTip` is the target tip the FAILING admission ran against, when the caller
  // knows it. It is only read for a `gate_failed` hold on a queue-owned job, where it is the retry
  // ledger's key; every other caller and reason ignores it (and the git fallback covers a caller that
  // does not pass one).
  function holdJobLocked(root, id, { reason, paths = [], base = null, failing = [], log = null, by = null, evidence = null, rerun = null, trustDir = null, firstAttemptAt = null, targetTip = null, quarantineRelease = null, revertPending = null, refundStart = false } = {}) {
    const job = readJob(root, id);
    if (!job) return null;
    // A terminal job is not the queue's to hold — the holder only ever moves a job that is still
    // pending, exactly as `ejectMembers` does.
    if (TERMINAL_STATES.includes(job.state)) return job;
    // Exclusion: a `kind: 'sync'` publish job has no submitter to act on a hold, so it is never
    // held (a held sync job is never runnable and `land sync` would wait on it forever). Its preview
    // stays advisory; a real conflict reaches terminal `blocked` through `conflictVerdict`.
    if (job.kind === 'sync') return job;
    // The WRITE-ONCE attempt stamp. The resolver spends a decidable attempt on a live
    // conflict hold and records WHEN the first one happened, so the bound runs from the attempt and
    // not from the hold's age. It is a NARROW patch — the hold is NOT rebuilt here (a rebuild would drop
    // `escalated`, i.e. an escalation another pass already delivered) — and it happens at most once per
    // conflict: a hold that already carries a `firstAttemptAt` is left exactly as it stands.
    // A re-stamp is a no-op — falling through rebuilt the hold with paths [].
    if (reason === 'conflict' && firstAttemptAt && job.hold && job.hold.reason === 'conflict') {
      if (queueOwned.conflictFirstAttempt(job)) return job;
      const stampedAt = String(firstAttemptAt);
      const next = {
        ...job,
        hold: { ...job.hold, firstAttemptAt: stampedAt },
        conflictAttempt: { at: stampedAt, tip: job.tip },
      };
      writeJob(root, next);
      return next;
    }
    const target = job.target || 'main';
    const pos = positionInOrder(readQueue(root).order, id);
    const pathList = (Array.isArray(paths) ? paths : []).map(String);
    const failList = (Array.isArray(failing) ? failing : []).map(String);
    const rerunText = typeof rerun === 'string' && rerun.trim() ? rerun.trim() : null;
    const att = buildHoldAttention(job, id, {
      reason, target, pos, paths: pathList, base, failing: failList, log, rerun: rerunText, trustDir, quarantineRelease, revertPending,
    });
    const attentionId = att ? att.id : null;
    if (job.hold && job.hold.attention_id === attentionId) return job;
    const timestamps = { ...(job.timestamps || {}) };
    delete timestamps.started;
    const at = nowIso();
    // The conflict's own age, carried across a target-move re-hold of the SAME tip and restarted
    // by a new one. Nothing else about a hold has an age that expires.
    const prior = job.conflictSince && typeof job.conflictSince === 'object' ? job.conflictSince : null;
    const conflictSince = prior && prior.at && prior.tip === job.tip ? prior : { at, tip: job.tip };
    // The attempt clock rides the job the same way, and for the same reason — a re-hold of
    // the SAME tip (a target move released it, the next preview re-held it) keeps the original first
    // attempt, so the bound is never re-armed; only a NEW tip starts a fresh clock.
    const priorAttempt = job.conflictAttempt && typeof job.conflictAttempt === 'object' ? job.conflictAttempt : null;
    const conflictAttempt = priorAttempt && priorAttempt.at && priorAttempt.tip === job.tip ? priorAttempt : null;
    // No LOCALLY-ADDRESSABLE submitter — the job was forwarded here from another box,
    // or the record names no session at all. The hold is still the right queue state (the job must not
    // be re-gated on a conflict the queue cannot resolve), but there is no notice this box may raise,
    // and a notice nobody can receive must become one somebody can act on: the request is recorded on
    // the hold, in the job file, where the CTM sweep that DELIVERS it reads it (this module only
    // writes). It survives a park into `holdHistory[]`, so the escalation word outlives the queue.
    const escalation = !att && (!queueOwned.sessionOf(job) || !queueOwned.noticeTargetIsLocal(job))
      ? { why: queueOwned.sessionOf(job) ? 'submitter_not_local' : 'submitter_absent', at }
      : null;
    // A refusal refunds the take it ended (the `...job` spread carries `starts` through otherwise).
    const next = { ...job, ...(refundStart && job.starts ? { starts: S.refundedStarts(job) } : {}),
      state: 'queued',
      hold: {
        reason,
        attention_id: attentionId,
        since: at,
        // Only a conflict hold has an age that expires; every other reason keeps the exact shape
        // it had (and `land status`'s `HELD:<reason>` tag).
        ...(reason === 'conflict' ? { firstSince: conflictSince.at } : {}),
        // The write-once attempt clock, preserved across a re-hold of the same tip.
        ...(reason === 'conflict' && conflictAttempt ? { firstAttemptAt: conflictAttempt.at } : {}),
        by,
        paths: pathList,
        // The directory a `repo_not_trusted` hold is about — the config file's own directory,
        // which is the identity a trust check compares (never the cwd, never an ancestor). Kept apart
        // from `paths` so the status text can still name the repository root.
        ...(trustDir ? { trustDir } : {}),
        base,
        // The REF the base lives on (`refs/heads/<target>`, the same
        // string `lib/landing/submit.js#branchRef` puts on a refusal), so the hold tells a reader — and,
        // through `remoteHoldCarry` above, the MIRROR whose job this is — WHAT to merge beside which
        // commit. Written only for a conflict hold, so every other reason keeps the exact shape it had.
        ...(reason === 'conflict' ? { targetRef: `refs/heads/${target}` } : {}),
        failing: failList,
        // What the release-fence hold NAMES -- the entries the refused
        // range releases (`{file, test}` rows) and the V it was measured against. On the RECORD, not just
        // in the sentence, so the text can be re-rendered from the hold later (a park, a mirror, a
        // `holdTextOf` reader) and so a reader can join the hold to `refs/landing/validated/main` without
        // parsing prose. Written only for this reason: every other hold keeps the exact shape it had.
        ...(reason === HOLD_REASON_QUARANTINE_RELEASE && quarantineRelease && typeof quarantineRelease === 'object'
          ? { quarantineRelease }
          : {}),
        // What a `revert_pending` hold NAMES (the landed auto-revert, its culprit and the two
        // commits), written by the refuser — on the RECORD so the text re-renders from facts.
        ...(reason === HOLD_REASON_REVERT_PENDING && revertPending && typeof revertPending === 'object' ? { revertPending } : {}),
        log,
        // The escalation this hold REQUESTS (never a local notice). `markHoldEscalated` records
        // the delivery beside it as `hold.escalated = { why, deliveredTo, at }`.
        ...(escalation ? { escalate: escalation } : {}),
      },
      attention: att,
      timestamps,
      ...(reason === 'conflict' ? { conflictSince } : {}),
      ...(reason === 'conflict' && conflictAttempt ? { conflictAttempt } : {}),
      // The retry ledger, on the JOB so
      // `releaseHoldLocked` (which moves `hold` into `holdHistory[]`) cannot take it with it. A
      // `gate_failed` hold grows it when the job is queue-owned OR the hold carries an `escalate` (an
      // escalated hold is the ADOPTION candidate — its tips are the evidence it folds). A conflict
      // hold, a sync job and a local, present, session-owned job keep the exact record they had.
      //
      // The ONE `fix_forward` request is opened only for a job the queue has TAKEN OVER: queue-owned
      // (`isQueueOwned`), adopted now (`isAdopted` — a still-present escalated hold past the bound), or
      // released earlier by the adoption rule itself (a `gate_failed` hold in `holdHistory` with
      // `how: 'target_moved'` -- only a queue-owned or ADOPTED hold is ever released that way; the
      // release deletes `job.hold`, so presence `isAdopted` cannot vouch for that history). A retry
      // tip alone is NOT proof: a hold the submitter's own retip released before the bound has one too.
      // `queueOwnedRetryFor` itself writes only once the tips reach 2 distinct entries.
      ...(reason === 'gate_failed' && (queueOwned.isQueueOwned(job) || escalation)
        ? { queueOwnedRetry: queueOwnedRetryForHold(root, job, id, failList, targetTip,
            queueOwned.isQueueOwnedOrAdopted(job) || (Array.isArray(job.holdHistory) && job.holdHistory.some((h) => h && h.reason === 'gate_failed' && h.how === 'target_moved'))) }
        : {}),
      // Only when the caller has evidence to carry (`ejectMembers`); a conflict hold names none, and
      // the job keeps whatever it already had.
      ...(evidence && typeof evidence === 'object' ? { attributed: evidence } : {}),
    };
    writeJob(root, next);
    appendTransition(root, { jobId: id, from: job.state, to: 'queued', reason: `hold:${reason}` });
    return next;
  }

  // Clear a hold. The hold record moves to `holdHistory[]` (nothing is ever deleted from the job
  // file — the history is why a reader can tell "held for 4 h, then fixed" from "never held"), and the
  // session is told the hold is over so a mid-fix lead does not keep working on a stale instruction.
  function releaseHoldLocked(root, id, { how } = {}) {
    const job = readJob(root, id);
    // No-op unless held: `releaseHold` is what `retipQueuedJob` calls on EVERY re-tip, and a job that
    // was never held must not grow an empty holdHistory or a spurious transition row.
    if (!job || !job.hold) return job;
    const releasedAt = nowIso();
    const history = Array.isArray(job.holdHistory) ? job.holdHistory : [];
    const rest = { ...job };
    const hold = rest.hold;
    delete rest.hold;
    // The ejection's `attributed` evidence belonged to the hold, not to the job: it moves into the
    // history entry, so a released job never carries a stale attribution into its next verdict.
    const evidence = rest.attributed;
    delete rest.attributed;
    const session = queueOwned.sessionOf(job);
    rest.holdHistory = [...history, { ...hold, ...(evidence ? { attributed: evidence } : {}), released_at: releasedAt, how }];
    // The release notice obeys the SAME locality test as the hold it releases
    // (`noticeTargetIsLocal`): a session on another box is not this box's to tell, so a forwarded job
    // is released with no notice rather than one that reads as local here and dies `target_gone`.
    rest.attention = session && queueOwned.noticeTargetIsLocal(job)
      ? S.attentionLib.buildAttention({
        session,
        source: 'landing',
        item: id,
        reason: 'released',
        cause: `${how}|${releasedAt}`,
        detail: `Landing job ${id} (${job.branch}) is no longer held (${how}); it continues at position ${positionInOrder(readQueue(root).order, id)}.`,
        next_step: 'nothing — it continues on its own.',
        continues_when: '',
      })
      : null;
    writeJob(root, rest);
    appendTransition(root, { jobId: id, from: job.state, to: job.state, reason: `hold_released:${how}` });
    return rest;
  }

  // The release half of the `repo_not_trusted` hold. Runs on EVERY
  // queue tick (`takeNextBatch`, i.e. already inside the state mutex, which is why it is the LOCKED
  // variant): a job held because its repository was not trusted is released — `how: 'repo_trusted'` —
  // the moment the directory the refusal named IS trusted, and it is runnable again in place, with
  // nothing to resubmit. It is not a terminal state and it is not a verdict: it is the same hold
  // machinery every other hold uses.
  //
  // Only this reason is touched, and a trust read that FAILS releases nothing: `isTrustedConfigDir`
  // answers false for an unreadable list, so a CTM outage holds jobs rather than releasing them.
  function releaseTrustHoldsLocked(root) {
    let released = 0;
    for (const id of readQueue(root).order) {
      const job = readJob(root, id);
      if (!job || !job.hold || job.hold.reason !== 'repo_not_trusted') continue;
      const dir = job.hold.trustDir || (Array.isArray(job.hold.paths) ? job.hold.paths[0] : null);
      if (!dir || !S.trustedRepos.isTrustedConfigDir(dir)) continue;
      releaseHoldLocked(root, id, { how: 'repo_trusted' });
      released += 1;
    }
    return released;
  }

  // The release half of a queue-owned `gate_failed` hold — the
  // second automatic release, run by `takeNextBatch` on every queue tick right after the trust pair
  // above (already inside the state mutex, hence the LOCKED variant). See `releaseQueueOwned` at module
  // level for the rule. The seams are resolved here, at call time (see `queueOwnedSeam`), and
  // `finishJobLocked` is the mutex-free terminal writer the release rule's cancel needs — the public
  // `finishJob` would deadlock, `state.withMutex` is not re-entrant.
  // The THIRD automatic release runs from here too — see `releaseFenceHolds`; its
  // refusal rule arrives the same way (`refusalForMember`), because this file may not require it.
  // And so does the fence's CODE input (`holdPredatesRunnerCode`), for the same reason.
  function releaseQueueOwnedHoldsLocked(root, targetTip, precomputed = null) {
    // `precomputed` is the map `takeNextBatch` took BEFORE this mutex, or the one
    // `measureHeldReleases` filed for this exact (root, targetTip) — see the measure/apply note above. A
    // sweep whose reason the map does not cover measures here, exactly as it did before; a sweep it
    // does cover applies the verdict and runs no git at all.
    const pending = precomputed instanceof Map
      ? { map: precomputed, fence: true, revert: true, queueOwned: true }
      : consumePendingMeasurement(root, targetTip);
    releaseFenceHolds(root, {
      readQueue, readJob, releaseHoldLocked, finishJobLocked, appendMetric, nowIso, revParseOrNull,
      refusalForMember: queueOwned.queueOwnedSeam(refusalForMember, 'refusalForMember'),
      releaseGuardAvailable: queueOwned.queueOwnedSeam(releaseGuardAvailable, 'releaseGuardAvailable'),
      holdPredatesRunnerCode: queueOwned.queueOwnedSeam(holdPredatesRunnerCode, 'holdPredatesRunnerCode'),
      precomputed: pendingMapFor(pending, 'fence'),
    });
    // The FOURTH automatic release (see `releaseRevertPendingHolds`). Its outcome stays out
    // of this function's return value, exactly as the fence's does: that count is `gate_failed`'s.
    releaseRevertPendingHolds(root, {
      readQueue, readJob, listJobs, releaseHoldLocked, appendMetric, nowIso, targetTip,
      revertPendingFor: queueOwned.queueOwnedSeam(revertPendingFor, 'revertPendingFor'),
      precomputed: pendingMapFor(pending, 'revert'),
    });
    // The FIFTH automatic release — the queue
    // ADOPTS an escalated `conflict` hold whose submitter cannot act (see `releaseAdoptedConflictHolds`
    // in parts/01). It re-merges the job's tip against today's target through the SAME `git.mergeTree`
    // the runner's own preview uses (`S.mergeTree`), then releases the hold on a clean merge or fails the
    // job loudly on a real one. Its outcome stays OUT of this function's return value, exactly as the
    // fence's and the revert's do: that count is `gate_failed`'s.
    queueOwned.releaseAdoptedConflictHolds(root, {
      readQueue, readJob, releaseHoldLocked, finishJobLocked, appendMetric, nowIso,
      targetTip, jobWorktree, mergeTree: S.mergeTree, appendMetricRow: appendQueueOwnedMetric,
    });
    const redSeam = queueOwned.queueOwnedSeam(stillRed, 'stillRed');
    // The release rule's `stillRed` is the ONE seam `releaseQueueOwned` runs itself, so the pre-measured
    // verdict reaches it through the seam it already takes: `green` is the pass's `cancel`, `unknown` its
    // `hold`, and anything else its target move. With no map — or a map that does not cover this reason —
    // the real rule is passed through untouched, and it measures here exactly as it did before.
    const redPending = pendingMapFor(pending, 'queueOwned');
    const redForTake = redPending && typeof redSeam === 'function'
      ? (r, job) => {
        const entry = redPending.get(tipHoldKey(job.id, job, targetTip));
        if (!entry) return 'unknown'; // not measured this tick -> the hold stands, never a release
        if (entry.disposition === 'cancel') return 'green';
        return entry.disposition === 'hold' ? 'unknown' : 'red';
      }
      : redSeam;
    return releaseQueueOwned(root, targetTip, {
      readQueue, readJob, releaseHoldLocked, finishJobLocked, appendMetric, nowIso,
      stillRed: redForTake,
    });
  }

  // Mark a hold escalated (the target session is gone, or it has not acted inside
  // ATTENTION_ACT_DEADLINE_MS). Set ONCE PER REASON — a hold is never auto-cancelled, the owner decides,
  // so this changes nothing about runnability; it is what makes a stuck hold visible on `land status`.
  //
  // `deliveredTo` is the recipient the escalation was actually DELIVERED to
  // (`lane_em` / `owner`) — the incident's gap was an escalation that was only MARKED, so the record
  // now says where it went, and a reader can tell "escalated to somebody" from "escalated to nobody".
  // Absent (every earlier caller) the record keeps the exact shape it had.
  //
  // ONCE PER REASON, never once per hold (see `holdEscalatedFor` above), so the
  // resolver's later `conflict_unresolved` is not dropped by the old `if (job.hold.escalated) return job;`
  // — every reason gets its own row in `hold.escalations[]` and `escalated` is the LATEST row.
  // The record keeps the HOLD it is about (`holdReason`), so a reader can tell a truthful record
  // from the incident's wordless one; absent for every earlier caller, so an old record is unchanged.
  function markHoldEscalatedLocked(root, id, { why, deliveredTo = null, holdReason = null } = {}) {
    const job = readJob(root, id);
    if (!job || !job.hold) return job;
    const reason = why === undefined || why === null ? '' : String(why);
    if (queueOwned.holdEscalatedFor(job.hold, reason)) return job;
    // Seed the history from an older single-object mark, so the summary row and the history agree
    // about what this hold has already had delivered to somebody.
    const history = Array.isArray(job.hold.escalations)
      ? job.hold.escalations.slice()
      : (job.hold.escalated && typeof job.hold.escalated === 'object' ? [job.hold.escalated] : []);
    const escalated = { why: reason, at: nowIso(), ...(deliveredTo ? { deliveredTo } : {}), ...(holdReason ? { holdReason: String(holdReason) } : {}) };
    const next = { ...job, hold: { ...job.hold, escalated, escalations: [...history, escalated] } };
    writeJob(root, next);
    return next;
  }

  // The EXPIRY. A conflict hold nobody acted on for `LAND_CONFLICT_PARK_MS` stops
  // being the queue's problem: the job moves to `parked_conflict` (terminal — the runner never picks
  // it, `queue.json` drops it) and LEAVES the queue, without losing the work. The hold itself is not
  // deleted: it moves into `holdHistory[]` released `how: 'parked'`, and `parked` records the facts a
  // reader needs (`at`, `why`, `paths`, `base`, `ageMs`, `firstSince`). Under the mutex, like
  // `markHoldEscalated`, and IDEMPOTENT: a second call (or a call for a job that is not conflict-held,
  // or one that is already terminal) returns the job exactly as it stands and writes nothing.
  function parkConflictHoldLocked(root, id, { why = 'conflict_expired', now } = {}) {
    const job = readJob(root, id);
    if (!job) return null;
    if (!job.hold || job.hold.reason !== 'conflict' || TERMINAL_STATES.includes(job.state)) return job;
    const atMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const parkedAt = new Date(atMs).toISOString();
    const firstSince = queueOwned.conflictFirstSince(job);
    const firstMs = firstSince === null ? NaN : Date.parse(firstSince);
    const history = Array.isArray(job.holdHistory) ? job.holdHistory : [];
    const rest = {
      ...job,
      state: PARKED_STATE,
      parked: {
        at: parkedAt,
        why,
        paths: Array.isArray(job.hold.paths) ? job.hold.paths : [],
        base: job.hold.base === undefined ? null : job.hold.base,
        ageMs: Number.isFinite(firstMs) ? Math.max(0, atMs - firstMs) : null,
        firstSince,
      },
      holdHistory: [...history, { ...job.hold, released_at: parkedAt, how: 'parked' }],
    };
    delete rest.hold;
    writeJob(root, rest);
    // OUT of the ordering authority — a parked job is not a queue entry any more (`depth`
    // counts `order`, and the runner takes from it). `writeQueue` is the same write `finishJobLocked`
    // makes for a terminal job.
    writeQueue(root, readQueue(root).order.filter((queuedId) => queuedId !== id));
    appendTransition(root, { jobId: id, from: job.state, to: PARKED_STATE, reason: PARKED_STATE });
    return rest;
  }

  // A `land submit` of a branch whose NEWEST job is `parked_conflict` is a RESUME,
  // not a fresh start: the new job carries `resumes: <parked id>` and the parked record gains
  // `resumedBy: <new id>`, so the audit trail says the parked work was picked up rather than
  // abandoned. Called with the id of the job the caller just created (`jobId`); the newest OTHER job
  // of the branch is what decides, and anything but `parked_conflict` there links nothing.
  function resumeParkedBranch(root, { branch, jobId } = {}) {
    return withMutex(root, () => {
      if (!branch || !jobId) return null;
      const newest = listJobs(root)
        .filter((job) => job && job.branch === branch && job.id !== jobId)
        .sort((left, right) => String(right.id).localeCompare(String(left.id)))[0];
      if (!newest || newest.state !== PARKED_STATE) return null;
      const job = readJob(root, jobId);
      // Only a job still in flight can be linked, and only once.
      if (!job || TERMINAL_STATES.includes(job.state) || job.resumes) return null;
      writeJob(root, { ...job, resumes: newest.id });
      writeJob(root, { ...newest, resumedBy: jobId });
      appendTransition(root, { jobId, from: job.state, to: job.state, reason: `resumes:${newest.id}` });
      return newest.id;
    });
  }

  // The jobs that have LEFT the queue as parked, newest first, and the numbers
  // `land status` prints. `runnable` is `isRunnableJob`'s count over the queue (`depth` stays
  // `order.length` so nothing that already reads it breaks), so a held job is counted in `held` and
  // never in `runnable` — the same split the ETA makes.
  function parkedJobs(root) {
    return listJobs(root)
      .filter((job) => job && job.state === PARKED_STATE)
      .sort((left, right) => String(right.parked && right.parked.at ? right.parked.at : '')
        .localeCompare(String(left.parked && left.parked.at ? left.parked.at : '')));
  }

  function parkedRows(root, now = Date.now()) {
    return parkedJobs(root).map((job) => {
      // The lineage counter, if a re-drive has touched this record (`parked.redrive`), or the
      // top-level `redrive` a re-drive carried onto the successor. `exhaustedAt` is write-once by the
      // sweep, so `redriveStale` is a pure read — no env knob is read here.
      const redrive = job.parked && job.parked.redrive && typeof job.parked.redrive === 'object'
        ? job.parked.redrive
        : (job.redrive && typeof job.redrive === 'object' ? job.redrive : null);
      return {
        id: job.id,
        branch: job.branch || '',
        at: job.parked && typeof job.parked.at === 'string' ? job.parked.at : null,
        why: job.parked && job.parked.why ? job.parked.why : null,
        paths: job.parked && Array.isArray(job.parked.paths) ? job.parked.paths : [],
        // Recomputed from `parked.at`, so the age a reader sees is the age NOW, not at the write.
        ageMs: parkedAgeMs(job, now),
        // How many re-drives this lineage has spent, and whether the bound is spent.
        redriveAttempts: redrive && Number.isInteger(redrive.attempts) ? redrive.attempts : null,
        redriveStale: Boolean(redrive && typeof redrive.exhaustedAt === 'string' && redrive.exhaustedAt),
      };
    });
  }

  function parkedAgeMs(job, now = Date.now()) {
    const at = job && job.parked && typeof job.parked.at === 'string' ? Date.parse(job.parked.at) : NaN;
    return Number.isFinite(at) ? Math.max(0, now - at) : null;
  }

  // The two status lines. Kept here, not in `bin/land.js`, because that file is size-frozen.
  // A parked job whose re-drive bound is spent gets a LOUD line — it is stale, it is not coming
  // back on its own, and a reader is told how old it is and that the re-drive is exhausted.
  function parkedLines(root, now = Date.now()) {
    const rows = parkedRows(root, now);
    return [
      `parked: ${rows.length}`,
      ...rows.map((row) => {
        const base = `  ${row.id} ${row.branch} parked ${queueOwned.formatAge(row.ageMs)} (${row.why || 'parked'})`;
        if (!row.redriveStale) return base;
        const attempts = row.redriveAttempts === null ? '' : ` after ${row.redriveAttempts} re-drive attempt(s)`;
        return `${base} — STALE: re-drive exhausted${attempts}; resubmit the branch or \`land cancel ${row.id}\``;
      }),
    ];
  }

  function statusCounts(root, now = Date.now()) {
    const order = readQueue(root).order;
    let runnable = 0;
    for (const id of order) {
      const job = readJob(root, id);
      // An unreadable record is not evidence of a runnable job, so it falls on the held side.
      if (queueOwned.isRunnableJob(job, now)) runnable += 1;
    }
    return { depth: order.length, runnable, held: order.length - runnable };
  }

  // The verdict a SINGLETON conflict reaches when no `landing.regenerate` entry owns
  // the conflicting paths. A lane job the conflict belongs to is HELD `conflict` at its own position —
  // its submitter merges the target in, resolves and re-tips — where this used to be terminal
  // `blocked`, which cost the job its place in the queue. A `kind: 'sync'` publish job has no branch
  // owner to fix it and keeps today's terminal `blocked` exactly as before. Kept here rather than in
  // `bin/land.js`, whose `runJobInner` is a size-budgeted function.
  function conflictVerdict(ctx, job, { built, gateSeconds = null, gate = null, progress = () => {} } = {}) {
    if (job.kind !== 'sync') {
      progress(`job ${job.id}: conflict in ${built.conflicts.join(', ')} — held`);
      return holdJob(ctx.root, job.id, { reason: 'conflict', paths: built.conflicts, base: built.base, by: 'singleton' });
    }
    progress(`job ${job.id}: conflict in ${built.conflicts.join(', ')} — blocked`);
    return finishJob(ctx.root, job.id, {
      state: 'blocked',
      reason: 'conflict',
      conflictPaths: built.conflicts,
      base: built.base,
      tree: built.tree,
      train: null,
      gate: null,
      timestamps: { ...job.timestamps, gated: nowIso() },
    }, { gateSeconds, gate });
  }

  // This was moved here from `bin/land.js` (which is at its file-size ceiling) and extended with
  // the hold: after every landing the target has moved, so every WAITING job's train is rebuilt against
  // the new tip — `merge-tree` only, no worktree and no commit object. The sweep is still advisory in
  // the count it returns, and a single uncomputable merge-tree still skips that job.
  //
  // What changed: an uncovered conflict against the target tip is no longer a silent preview.
  // The job is HELD, so the submitting session hears about it hours before the job would have reached
  // the head of the queue, and it is not runnable, so the queue stops burning a train on a merge it
  // already knows cannot happen. What also changed: when a later sweep finds the conflict
  // gone, the hold is released as `target_moved` — the job continues in place.
  function sweepConflictPreviews(ctx, workdir, config, sweepDeps = {}) {
    const { revParseOrNull, branchRef, mergeTree, pathCoverage, previewSignature: signatureOf = queueOwned.previewSignature, progress = () => {} } = sweepDeps;
    const tip = revParseOrNull(workdir, branchRef(config.target));
    if (!tip) return 0;
    let written = 0;
    for (const id of readQueue(ctx.root).order) {
      const job = readJob(ctx.root, id);
      if (!job || job.state !== 'queued') continue;
      let merged;
      try {
        merged = mergeTree(workdir, tip, job.tip);
      } catch (error) {
        /* REPORT: the sweep is advisory — `runJob` re-decides the real conflict when the job is taken,
           so one job whose merge-tree cannot be computed is skipped and keeps its previous preview */
        progress(`job ${id}: conflict preview skipped (${error && error.message ? error.message : String(error)})`);
        continue;
      }
      const { uncovered } = pathCoverage(config, merged.conflicts);
      const next = uncovered.length ? { base: tip, paths: merged.conflicts, checkedAt: nowIso() } : null;
      const before = job.conflictPreview === undefined ? null : job.conflictPreview;
      if (signatureOf(before) !== signatureOf(next)) {
        updateJob(ctx.root, id, { conflictPreview: next });
        written += 1;
        progress(next ? `job ${id}: will conflict on ${next.paths.join(', ')}` : `job ${id}: conflict cleared`);
      }
      // The hold is decided from the preview, NOT from whether the preview just changed: a job held by
      // an earlier pass whose conflict is unchanged is still held (`holdJob` is idempotent and writes
      // nothing), and a job whose preview predates this change still gets held on the first pass.
      if (next) holdJob(ctx.root, id, { reason: 'conflict', paths: next.paths, base: tip, by: 'preview' });
      else if (job.hold && job.hold.reason === 'conflict') releaseHold(ctx.root, id, { how: 'target_moved' });
    }
    // The WARM pass runs behind this one — it predicts each waiting job's merged tree and plans it, and
    // the count it returns is advisory too. It is NOT awaited: a warm plan moves a worktree and reads
    // the result cache, so it must never delay the sweep, and anything it throws (or rejects with) is
    // REPORTed through the same `progress`.
    if (typeof sweepDeps.warm === 'function') {
      const failed = (error) => progress(`warm sweep skipped (${error && error.message ? error.message : String(error)})`);
      try {
        const pending = sweepDeps.warm(ctx, workdir, config, sweepDeps);
        if (pending && typeof pending.catch === 'function') pending.catch(failed);
      } catch (error) {
        /* REPORT: the warm pass is advisory — a sweep that cannot warm is still a good sweep */
        failed(error);
      }
    }
    return written;
  }

  // The two facts a WAITER needs (`land wait`, `land submit --wait`). A held job
  // is not terminal (it keeps `queued` and its position) but nothing more happens to it until
  // its OWN submitter acts, so a terminal-only wait blocks WAIT_TIMEOUT_MS (4 h) on a job that is
  // already settled for the waiter. The verdict is the hold's OWN sentence (`job.attention`), and the
  // exit code is `blocked`'s — 1.
  function isSettledForWaiter(job) {
    return Boolean(job) && (TERMINAL_STATES.includes(job.state) || queueOwned.isHeld(job));
  }

  function waiterLine(id, job) {
    if (queueOwned.isHeld(job)) return `job ${id}: ${queueOwned.holdTextOf(job)}`;
    return `job ${id} ${job.state}${job.reason ? ` (${job.reason})` : ''}`;
  }

  return {
    appendTransition,
    holdJob,
    holdJobLocked,
    // The non-blocking twins the CTM main thread uses (see each function's note). Exported
    // alongside the sync pair so `queue/init/01.js` re-exports them on the facade; the runner/CLI keep
    // the sync pair exactly as before.
    holdJobAsync,
    releaseHold,
    releaseHoldLocked,
    releaseHoldAsync,
    releaseTrustHolds,
    releaseTrustHoldsLocked,
    // The second automatic release — a queue-owned `gate_failed` hold is
    // released when the target tip moves past the tip it failed on.
    releaseQueueOwnedHolds,
    releaseQueueOwnedHoldsLocked,
    markHoldEscalated,
    markHoldEscalatedAsync,
    // The expiry, the resume link and the two status readers.
    parkConflictHold,
    parkConflictHoldAsync,
    resumeParkedBranch,
    parkedRows,
    parkedLines,
    statusCounts,
    conflictVerdict,
    sweepConflictPreviews,
    isSettledForWaiter,
    waiterLine,
  };
}
exports.queueOwnedQuarantineEntries = queueOwnedQuarantineEntries;
exports.appendQueueOwnedMetric = appendQueueOwnedMetric;
exports.releaseQueueOwned = releaseQueueOwned;
exports.runGitOrNull = runGitOrNull;
exports.gitLines = gitLines;
exports.isLedgerPath = isLedgerPath;
exports.fenceTipDelta = fenceTipDelta;
exports.fenceLedgersMatch = fenceLedgersMatch;
exports.fenceSupersedePatch = fenceSupersedePatch;
exports.releaseFenceHolds = releaseFenceHolds;
exports.releaseRevertPendingHolds = releaseRevertPendingHolds;
// The MEASURE half of the automatic releases — the caller runs it BEFORE its mutex
// (see the measure/apply note above). Reached from `queue-batches.js#takeNextBatch` by a lazy require of
// THIS file: the queue facade's own arrow to `releaseQueueOwnedHoldsLocked` cannot carry the map (its
// signature is `(root, targetTip)`), so it travels through this module's state instead.
exports.measureHeldReleases = measureHeldReleases;
exports.consumePendingMeasurement = consumePendingMeasurement;
exports.jobWorktree = jobWorktree;
exports.positionInOrder = positionInOrder;
exports.buildHoldAttention = buildHoldAttention;
exports.holdNoticeOf = holdNoticeOf;
exports.remoteHoldNoticeOf = remoteHoldNoticeOf;
exports.createQueueHolds = createQueueHolds;
