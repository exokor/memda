'use strict';
const S = require('../state');
const HOLD_REASON_QUARANTINE_RELEASE = 'quarantine_release_unvalidated';
const HOLD_REASON_REVERT_PENDING = 'revert_pending';
const VALIDATED_REF = 'refs/landing/validated/main';



// The one predicate. Pure, and the only export that needs no queue state at all, so it stays a
// plain module-level function (it is also the one other modules require by name —
// `eventual-controller.js`).
function isHeld(job) {
  return Boolean(job && job.hold);
}

// Is this job RUNNABLE right now — would a runner take it if it reached the head of the queue?
// Two existing holds say no: the submitter's own hold (`isHeld`) and the INCONCLUSIVE gate's retry
// window (`retryNotBefore`, which `heldCell` already renders). ONE copy of the rule, read by `land
// status`'s counts and by the ETA, so the count a reader is shown and the delay they are quoted can
// never disagree. Pure: `now` is passed in.
function isRunnableJob(job, now = Date.now()) {
  if (!job) return false;
  if (isHeld(job)) return false;
  return !(Number.isFinite(job.retryNotBefore) && job.retryNotBefore > now);
}

// Is this job the
// QUEUE's own — one nobody submitted, and therefore one no person can be asked to act on?
//
// THE FAILURE: an AUTOMATIC quarantine job — the queue
// submitted it itself (`submittedBy.session: null`, `kind: 'quarantine'`, `priorityHistory[0].via:
// 'auto_quarantine'`). Its admission lint failed, so the runner held it `gate_failed` with
// `escalate.why: 'submitter_absent'`. The fix landed on main later, and nothing re-admitted
// the job: `isHeld` is `Boolean(job.hold)` and only a PERSON releases a `gate_failed` hold. It sat
// held for hours, escalated to an owner who is not there. An escalation to a submitter who does not exist
// is not a route; this predicate is how the queue tells "mine to answer for" from "a session's".
//
// EXACTLY two shapes qualify, and nothing else: no submitter session (`submittedBy.session` null or
// absent) AND (`kind === 'quarantine'` OR some `priorityHistory[i].via === 'auto_quarantine'` — how
// the queue records that IT was the submitter). A session-owned job is NOT queue-owned and keeps
// today's behaviour byte for byte: only a person releases its hold, and it never grows a
// `queueOwnedRetry` record. Pure — no repository state, no clock.
function isQueueOwned(job) {
  if (!job || typeof job !== 'object') return false;
  if (sessionOf(job)) return false;
  if (job.kind === 'quarantine') return true;
  const history = Array.isArray(job.priorityHistory) ? job.priorityHistory : [];
  return history.some((entry) => entry && entry.via === 'auto_quarantine');
}

// --- ADOPTION —
// THE QUEUE TAKES OVER A `gate_failed` HOLD ITS SUBMITTER CANNOT ACT ON.
//
// THE PROBLEM. Most held job-hours sat on holds whose
// `hold.escalate.why` was `submitter_absent` or `submitter_not_local` — a hold waiting for a person the
// holder had ALREADY marked as unable to act. A `gate_failed` hold is released automatically only for a
// queue-owned job (`isQueueOwned` above), so nearly all closed `gate_failed` holds ended with a human
// retip. The rule: the queue fixes failures itself instead of asking around.
//
// THE RULE. A `gate_failed` hold whose escalation names a submitter who cannot act, and whose age
// has reached `LAND_ADOPT_HOLD_MS` (default 30 min), is ADOPTED: from then on every queue-owned rule
// applies to it — it releases on a target move (`how: 'target_moved'`) exactly like a queue-owned
// job, and it grows the same `queueOwnedRetry` ledger so a second distinct tip opens ONE `fix_forward`
// request. Adoption changes WHO acts, never whether the job exists: it keeps its id, its place and its
// `state: 'queued'`, and a retip still releases it (`how: 'retip'`, unchanged).
//
// `isQueueOwned` itself is deliberately UNCHANGED and stays the predicate the notice and escalation code
// reads; this is a second, narrower arm beside it, read ONLY by the `gate_failed` release/retry path.
// Everything here is PURE: no queue state, no clock of its own — the caller passes `now`.

const ADOPTABLE_REASONS = Object.freeze(['gate_failed']);
const ADOPT_WHYS = Object.freeze(['submitter_absent', 'submitter_not_local']);
const ADOPT_HOLD_MS_DEFAULT = 1_800_000;

// A new switch defaults ON in SOURCE (`!== '0'`), never via plist/.env. A caller that passes no
// env at all (a bare tool, a test) is "on".
function adoptionEnabled(env = process.env) {
  return !env || env.LAND_ADOPT_HOLDS !== '0';
}

// The adoption bound. `LAND_ADOPT_HOLD_MS` when it parses to a finite number > 0, else 30 min. An
// unreadable or non-positive override FALLS BACK rather than adopting at once (`0`) or never (`NaN`).
function adoptHoldMs(env = process.env) {
  const raw = env && env.LAND_ADOPT_HOLD_MS !== undefined ? Number(env.LAND_ADOPT_HOLD_MS) : NaN;
  return Number.isFinite(raw) && raw > 0 ? raw : ADOPT_HOLD_MS_DEFAULT;
}

// The predicate. Every clause is required, so a hold that is not a `gate_failed` hold, names no
// escalated why, rides a job that is not (still) queued, or is younger than the bound is NOT adopted —
// and never adopted by accident. A missing/unparseable `since` yields `NaN`, and `NaN >= n` is false.
function isAdopted(job, nowMs = Date.now(), env = process.env) {
  if (!adoptionEnabled(env)) return false;
  if (!job || typeof job !== 'object') return false;
  const hold = job.hold && typeof job.hold === 'object' ? job.hold : null;
  if (!hold) return false;
  if (!ADOPTABLE_REASONS.includes(hold.reason)) return false;
  const escalate = hold.escalate && typeof hold.escalate === 'object' ? hold.escalate : null;
  if (!escalate || !ADOPT_WHYS.includes(escalate.why)) return false;
  if (job.state !== undefined && job.state !== 'queued') return false;
  return (nowMs - Date.parse(hold.since)) >= adoptHoldMs(env);
}

// The ONE predicate the `gate_failed` release/retry path reads: a job the queue already owns OR one it
// has now adopted. Every other reader of "queue-owned" (notice, escalation, `land status`) keeps reading
// `isQueueOwned` unchanged.
function isQueueOwnedOrAdopted(job, nowMs = Date.now(), env = process.env) {
  return isQueueOwned(job) || isAdopted(job, nowMs, env);
}

// The instant a CONFLICT hold became true. `hold.since` is NOT it: a target move RELEASES the
// hold (`how: 'target_moved'`) and the next preview pass re-holds the same tip, so `since` restarts
// while the job has been unlandable the whole time (an observed tail). The age is carried on the
// JOB — `conflictSince: { at, tip }` — because a release keeps the job (it only moves `hold` into
// `holdHistory`), and mirrored onto the active hold as `firstSince`, which is what a reader of the
// hold sees. A tip change is a NEW conflict, so `at` restarts. A hold written before this field
// existed falls back to `hold.since`, which can only ever UNDER-state the age.
function conflictFirstSince(job) {
  const hold = job && job.hold && typeof job.hold === 'object' ? job.hold : null;
  const carried = job && job.conflictSince && typeof job.conflictSince === 'object' ? job.conflictSince : null;
  if (hold && typeof hold.firstSince === 'string' && hold.firstSince) return hold.firstSince;
  if (carried && typeof carried.at === 'string' && carried.at) return carried.at;
  if (hold && typeof hold.since === 'string' && hold.since) return hold.since;
  return null;
}

// The instant the
// queue spent its FIRST resolve attempt on this conflict — the write-once clock the bound runs on.
// `null` until the first attempt, and NEVER `hold.since`/`firstSince`: the hold's own age is what
// rejected ("a hold already older than the bound when the resolver first runs was escalated with ZERO
// attempts"). Carried on the JOB (`conflictAttempt: { at, tip }`) exactly like `conflictSince` above, so
// a release/re-hold of the SAME tip keeps the original clock — a re-hold RE-ARMS nothing —
// while a NEW tip is a new conflict with no attempt yet.
function conflictFirstAttempt(job) {
  const hold = job && job.hold && typeof job.hold === 'object' ? job.hold : null;
  const carried = job && job.conflictAttempt && typeof job.conflictAttempt === 'object' ? job.conflictAttempt : null;
  if (hold && typeof hold.firstAttemptAt === 'string' && hold.firstAttemptAt) return hold.firstAttemptAt;
  if (carried && typeof carried.at === 'string' && carried.at) return carried.at;
  return null;
}

// --- THE QUEUE ADOPTS AN ESCALATED
// `conflict` HOLD TOO — THE SAME BOUND, THE SAME SWITCHES, A DIFFERENT ANSWER.
//
// THE PROBLEM. Conflict holds account for most held job-hours, and several sat idle for hours with
// `hold.escalate.why` = `submitter_not_local` / `submitter_absent`: the
// holder had ALREADY marked the submitter as unable to act, so no person was ever going to release
// them and the resolver never cleared them. A `conflict` hold is unlike a `gate_failed` one — a target
// move alone does not make it stale — so it cannot just be released on a tip change; the conflict has
// to be RE-DECIDED.
//
// THE RULE. An escalated `conflict` hold whose age has reached `LAND_ADOPT_HOLD_MS` is ADOPTED (the
// SAME `adoptionEnabled` / `adoptHoldMs` / `ADOPT_WHYS` as above — no new switch). On the queue
// tick the queue then RE-MERGES the job's tip against the CURRENT target tip with the runner's own
// merge oracle (`git.mergeTree` — the queue reuses its existing merge machinery, it does not invent a
// second one), and the merge decides the job's fate:
//   * a CLEAN merge means the conflict is GONE, so the hold is RELEASED (`how: CONFLICT_ADOPTED_RETIP`)
//     and the job is reqeueued onto main IN PLACE — the train lands it like any other queued job;
//   * a merge that STILL CONFLICTS is FAILED LOUDLY (`state: 'failed'`, reason CONFLICT_UNRESOLVABLE)
//     with the conflict paths on the record and the normal terminal notice — never left idle, never
//     silently dropped, never force-resolved.
//
// The age is the conflict's OWN first-since (`conflictFirstSince` — the clock a target-move
// release does not restart), never the live hold's `since`, which a re-hold resets.
//
// Pure predicate plus one sweep. Both are module-level (the factory in `02-queue-owned-2.js` is at its
// function-size ceiling) and the sweep takes every reader/writer injected, exactly like
// `releaseQueueOwned` beside it (isolation: a failure inside the sweep is a non-answer for that
// job, never a throw out of the queue tick).
const CONFLICT_ADOPTED_RETIP = 'conflict_adopted_retip';
const CONFLICT_UNRESOLVABLE = 'conflict_unresolvable';

// The predicate — `isAdopted` for the `conflict` reason. Every clause is required and the
// reasons/switches are the SHARED ones (`ADOPT_WHYS`, `adoptionEnabled`, `adoptHoldMs`), so a hold that
// is not a conflict hold, names no escalated why, rides a job that is not (still) queued, is younger
// than the bound, or finds adoption switched off (`LAND_ADOPT_HOLDS=0`) is NOT adopted.
function isConflictAdopted(job, nowMs = Date.now(), env = process.env) {
  if (!adoptionEnabled(env)) return false;
  if (!job || typeof job !== 'object') return false;
  const hold = job.hold && typeof job.hold === 'object' ? job.hold : null;
  if (!hold || hold.reason !== 'conflict') return false;
  const escalate = hold.escalate && typeof hold.escalate === 'object' ? hold.escalate : null;
  if (!escalate || !ADOPT_WHYS.includes(escalate.why)) return false;
  if (job.state !== undefined && job.state !== 'queued') return false;
  return (nowMs - Date.parse(conflictFirstSince(job))) >= adoptHoldMs(env);
}

/**
 * The FIFTH automatic release — run on the queue tick (inside `takeNextBatch`'s mutex, beside
 * the trust pair, the queue-owned `gate_failed` sweep, the fence sweep and the revert sweep). For every
 * ADOPTED conflict hold (`isConflictAdopted`) it re-merges the job's tip against the CURRENT target tip
 * (`deps.targetTip` — the very tip the take is about to run against) and either RELEASES the hold
 * (clean merge) or FAILS the job (still conflicting).
 *
 * `deps` mirrors `releaseQueueOwned`'s — all of them the queue's own readers/writers, injected — plus
 * `targetTip` (the target oid `releaseQueueOwnedHoldsLocked` already received; a falsy one means there
 * is nothing to merge against and nothing moves), `jobWorktree` (which checkout to re-merge in, read
 * through `02-queue-owned-2.js`'s own reader), `mergeTree` (the runner's `git.mergeTree` oracle, handed
 * in so this module keeps no git edge of its own) and `appendMetricRow` (the caller's row writer, the
 * same `appendQueueOwnedMetric`). With no `mergeTree`, or no `targetTip` — a bare tool or a focused
 * unit test that never wired them — the sweep re-decides NOTHING and returns an empty map; a hold it
 * cannot re-merge simply STANDS, which is the safe direction.
 *
 * @returns {Map<string, 'released'|'failed'>} what happened, per job id — empty when nothing moved.
 */
function releaseAdoptedConflictHolds(root, deps = {}) {
  const {
    readQueue, readJob, releaseHoldLocked, finishJobLocked = null, appendMetric = null,
    appendMetricRow = null, nowIso = null, jobWorktree = null, mergeTree = null,
    targetTip = null, env = process.env, nowMs = null,
  } = deps;
  const done = new Map();
  if (typeof readQueue !== 'function' || typeof readJob !== 'function' || typeof releaseHoldLocked !== 'function') return done;
  if (typeof mergeTree !== 'function' || !targetTip) return done; // nothing to merge against -> nothing moves
  const at = () => (typeof nowIso === 'function' ? nowIso() : new Date().toISOString());
  const metric = typeof appendMetricRow === 'function'
    ? (id, reason, extra) => appendMetricRow(appendMetric, root, id, at(), { reason, ...extra })
    : () => {};
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  for (const id of readQueue(root).order) {
    const job = readJob(root, id);
    if (!job || !isConflictAdopted(job, now, env)) continue;
    // A checkout the re-merge cannot run in (no worktree, no repository) is a NON-ANSWER: the hold
    // stands, exactly as the other sweeps leave a hold they cannot re-measure.
    const cwd = typeof jobWorktree === 'function' ? jobWorktree(job) : null;
    if (!cwd) continue;
    let merged;
    try {
      // The runner's own oracle, in the shape `conflict-resolve.js#defaultTryMerge` reads it: the job's
      // tip merged against the current target tip, writing no commit object.
      merged = mergeTree(cwd, job.tip, targetTip);
    } catch (error) {
      /* expected: a merge the checkout cannot compute is a non-answer, never evidence — the hold stands */
      void error;
      continue;
    }
    const paths = merged && Array.isArray(merged.conflicts) ? merged.conflicts.map(String) : [];
    if (!paths.length) {
      // The conflict is GONE: release the hold so the job is requeued onto main in place, and record
      // ONE row. The release writes the `holdHistory` entry (`how: CONFLICT_ADOPTED_RETIP`).
      releaseHoldLocked(root, id, { how: CONFLICT_ADOPTED_RETIP });
      metric(id, CONFLICT_ADOPTED_RETIP, { targetTip, tip: job.tip });
      done.set(id, 'released');
      continue;
    }
    // Still conflicting. FAIL LOUDLY through the caller's own terminal writer; with no writer (a bare
    // test) the hold stands rather than the job being dropped on the floor. The hold moves into
    // `holdHistory` so a terminal job never still reads as held.
    if (typeof finishJobLocked !== 'function') continue;
    const history = Array.isArray(job.holdHistory) ? job.holdHistory : [];
    const failedAt = at();
    finishJobLocked(root, id, {
      state: 'failed',
      reason: CONFLICT_UNRESOLVABLE,
      conflictPaths: paths,
      error: { code: CONFLICT_UNRESOLVABLE, message: `still conflicts with the target on ${paths.join(', ')}` },
      hold: null,
      holdHistory: [...history, { ...job.hold, released_at: failedAt, how: CONFLICT_UNRESOLVABLE }],
      timestamps: { ...(job.timestamps || {}), gated: failedAt },
    });
    metric(id, CONFLICT_UNRESOLVABLE, { targetTip, tip: job.tip, paths });
    done.set(id, 'failed');
  }
  return done;
}

// Has THIS hold already had an escalation recorded FOR THIS REASON? ONE record
// per reason, never one per hold: a hold was left with only its `submitter_not_local`
// mark because a second pass's `conflict_unresolved` hit the once-only guard at
// lib/program/conflict-escalate.js and was dropped. `escalations` is the append-only record;
// `escalated` stays the single summary row (the LATEST) so every existing reader — `land status`'s
// `hold.escalated.why`, the deadline sweep's truthiness check — keeps working unchanged.
function escalationReasonOf(record) {
  if (!record || typeof record !== 'object') return '';
  return record.why === undefined || record.why === null ? '' : String(record.why);
}

function holdEscalatedFor(hold, reason) {
  if (!hold || typeof hold !== 'object') return false;
  const want = reason === undefined || reason === null ? '' : String(reason);
  if (Array.isArray(hold.escalations)) {
    return hold.escalations.some((row) => row && escalationReasonOf(row) === want);
  }
  return Boolean(hold.escalated) && escalationReasonOf(hold.escalated) === want;
}

// The "conflict verdict /
// preview sweep" — THE HOLD IS WHAT STARTS THE RESOLUTION. This is the ONE reader of the fact a
// conflict hold carries, and it lives in the module that WRITES the hold, so the resolver and the writer
// cannot disagree about what a held conflict is: its paths (the files the commit collided on) and the
// instant the job became unlandable (`conflictFirstSince` above — never `hold.since`, which a target move
// restarts). `lib/landing/conflict-resolve.js` reads it by name for the paths, and the
// bound is measured from `firstAttemptAt` (`conflictFirstAttempt` above — `null` means "never attempted",
// which is always attempted); every other field is context for the notice and the fix request.
//
// Pure — no queue state, no I/O — and read from outside through this module's own NO-CYCLE rule (the
// resolver may require this file; this file may never require the resolver back).
//
// `null` for anything that is NOT a live conflict hold: no hold at all, a hold for another reason
// (`gate_failed`, `base_broken`), or a job whose hold already moved to `holdHistory` — a parked job is a
// terminal outcome, not a resolution the queue still owes.
function heldConflictOf(job) {
  const hold = job && job.hold && typeof job.hold === 'object' ? job.hold : null;
  if (!hold || hold.reason !== 'conflict') return null;
  return {
    reason: 'conflict',
    jobId: job.id === undefined || job.id === null ? null : String(job.id),
    paths: Array.isArray(hold.paths) ? hold.paths.map(String) : [],
    firstSince: conflictFirstSince(job),
    // The write-once attempt clock — `null` when the queue has never spent an attempt on
    // this conflict, which must be ATTEMPTED however old the hold is.
    firstAttemptAt: conflictFirstAttempt(job),
    base: typeof hold.base === 'string' && hold.base ? hold.base : null,
    by: typeof hold.by === 'string' && hold.by ? hold.by : null,
    target: typeof job.target === 'string' && job.target ? job.target : null,
    branch: typeof job.branch === 'string' && job.branch ? job.branch : null,
    tip: typeof job.tip === 'string' && job.tip ? job.tip : null,
  };
}

// An age in the one shape both readers print. Coarse on purpose — the decision is measured
// in days and "26h" reads better than "26.4 h". `null` (no readable stamp) renders as `?`, never `0`.
function formatAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '?';
  const hours = Math.floor(ms / S.HOUR_MS);
  if (hours < 1) return `${Math.max(0, Math.floor(ms / 60_000))}m`;
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

// The exact text, one branch per hold reason. `pos` is the 1-based place in `readQueue().order`.
//
// `rerun` is the exact command that reproduces a lint failure —
// the same sentence the terminal `attributed.wake` carries. When the holder has it, the submitter's
// ONE instruction is "run this, then fix it", so the rerun command leads the `next_step` instead of
// being lost with the terminal record the hold replaces. Absent (a conflict hold, or an attribution
// with no identity), the text is exactly what it was.
function holdText({ reason, id, branch, pos, target, paths, base, failing, log, rerun, trustDir = null, quarantineRelease = null, revertPending = null }) {
  // main carries an auto-revert of commits this branch still holds, so landing it keeps them
  // reverted — nothing is red, so the gate sentence would be a lie. Facts come from the hold record.
  // `same_branch` reverts the revert (that IS the re-land); `ancestor`/missing merges main.
  if (reason === HOLD_REASON_REVERT_PENDING) {
    const held = revertPending && typeof revertPending === 'object' ? revertPending : {};
    const label = (commit, fallback) => `${fallback}${commit ? ` (${String(commit).slice(0, 10)})` : ''}`;
    const head = `Landing job ${id} (${branch}) is HELD at position ${pos}: main carries auto-revert ${label(held.revertCommit, held.revertJobId || 'the auto-revert')} of ${label(held.culpritCommit, held.culpritJobId || 'the culprit')}`;
    if (held.matchedBy === 'same_branch') return { detail: `${head}, and this branch still holds the reverted commits — landing it keeps them reverted.`, next_step: `re-land by reverting the revert on ${branch} (\`git revert ${held.revertCommit || '<revertCommit>'}\`), fix the red, commit, and run land submit — the new tip releases this hold (\`land release ${id}\` clears it too).` };
    return { detail: `${head} — this branch carries the culprit's commits because it was cut before the revert, so landing it keeps them reverted.`, next_step: `merge (or rebase onto) current ${target}, which already carries the revert, then run land submit — the new tip releases this hold (\`land release ${id}\` clears it too) — do NOT revert the revert: that re-lands ${held.culpritJobId || 'the culprit'}'s change.` };
  }
  // The release fence refused this member BEFORE it landed. Nothing is
  // red and no gate ran, so the send-it-to-the-gate sentence would be a lie; the two real ways out are
  // named, in the order they cost the submitter least: WAIT for the fence, or the OWNER's own words.
  // The entries it names come from the hold itself (`quarantineRelease.entries`, written by the refuser),
  // never from the caller's prose, and `V` is named as the sha the fence stood on when it refused.
  //
  // Nothing releases this hold BY ITSELF: a held job is never drawn (`isHeld` is in the runnable filter),
  // and the two automatic sweeps (`releaseTrustHoldsLocked`, `releaseQueueOwnedHoldsLocked`) are for other
  // reasons. So the sentence asks for the action that really clears it — a re-submit (`retipQueuedJob`
  // releases any hold in place) or `land release` — and never promises a landing that would not happen.
  if (reason === HOLD_REASON_QUARANTINE_RELEASE) {
    const held = quarantineRelease && typeof quarantineRelease === 'object' ? quarantineRelease : {};
    const entries = Array.isArray(held.entries) && held.entries.length ? held.entries.join('; ') : null;
    const v = held.v ? String(held.v).slice(0, 10) : null;
    return {
      detail: `Landing job ${id} (${branch}) is HELD at position ${pos}: its own range RELEASES ${entries || (failing && failing.length ? failing.join(', ') : 'a quarantine-ledger entry')}`
        + ` — a quarantine the release fence has not proved yet${v ? ` (${VALIDATED_REF} is at ${v})` : ''}.`,
      next_step: `wait for a verifier PASS that moves ${VALIDATED_REF} past the quarantine commit, then re-submit the branch — `
        + 'a re-submit clears this hold (`land release <jobId>` clears it too) and the release is measured again; '
        + "or, if the release is ordered now, add a `Quarantine-Release-Override: <the owner’s exact words>` trailer to the release commit and run land submit.",
    };
  }
  if (reason === 'gate_failed') {
    return {
      detail: `Landing job ${id} (${branch}) is HELD at position ${pos}: the batch gate failed on files attributed to it: ${failing.join(', ')}${log ? ` (log: ${log})` : ''}.`,
      next_step: rerun
        ? `${rerun} Then fix it on ${branch}, commit through the gate, and run land submit.`
        : `fix the failure on ${branch}, commit through the gate, then run land submit.`,
    };
  }
  // The gate ALREADY failed on these files at this very tip and main is not
  // red on them, so re-gating the member unchanged would spend the slot to learn what the record says. A
  // re-tip (a new commit through `land submit`) releases the hold (`retipQueuedJob`).
  if (reason === 'known_red') {
    return {
      detail: `Landing job ${id} (${branch}) is HELD at position ${pos}: the batch gate already failed on ${(failing || []).join(', ')} at this tip and main is not red on them.`,
      next_step: `fix forward on ${branch}, commit through the gate, then run land submit — the new tip releases the hold.`,
    };
  }
  // The repository's `.ctm.json` may run commands, and its directory is
  // not on this machine's trust list — so the job is HELD (never dropped, never failed terminally) and
  // it continues by itself on the next tick once the repo is trusted. The ONE sentence is the loader's
  // own refusal text (`trustedRepos.untrustedRepoMessage`), so a submitter reading `land status` gets
  // the same repo realpath and the same exact command as a fresh `land submit` would print.
  if (reason === 'repo_not_trusted') {
    const repoRoot = paths.length ? paths[0] : null;
    const dir = trustDir || repoRoot;
    return {
      detail: `Landing job ${id} (${branch}) is HELD at position ${pos}: `
        + `${dir ? S.trustedRepos.untrustedRepoMessage(repoRoot || dir, { configDir: dir, readError: S.trustedRepos.lastReadError() }) : 'its repository is not trusted.'}`,
      next_step: `trust the repository on the machine itself (${dir ? S.trustedRepos.trustCommand(dir) : 'see the trust setting'}), `
        + 'then it continues on its own — nothing to resubmit.',
    };
  }
  // The ONE sentence names the
  // base oid the submitter must merge (as a full oid, not the truncated one the detail line shows) AND
  // tells the truth about obtaining it — the remedy is the honest negative from the ONE remedy table
  // (`lib/landing/remedies.js`), never a fetch command that cannot work on this box.
  return {
    detail: `Landing job ${id} (${branch}) is HELD at position ${pos}: it conflicts with ${target} at ${String(base || '').slice(0, 10)} on ${paths.join(', ')}.`,
    next_step: `merge ${target} (base ${base || '?'}) into ${branch}, resolve, commit through the gate, then run land submit. Note: ${S.conflictRemedy().why}.`,
  };
}

// `checkedAt` moves on every sweep, so the change test compares the two facts a reader acts on — the
// base the preview was measured against and the paths it names — never the timestamp. It lives here
// (the sweep is its only caller) and is still overridable through `deps.previewSignature`.
function previewSignature(preview) {
  if (!preview) return '-';
  const paths = Array.isArray(preview.paths) ? preview.paths.join(',') : '';
  return `${preview.base || ''}:${paths}`;
}

// Fix #1 of the review: the sentence a WAITER is shown. A held job is not terminal, so
// `land wait` / `land submit --wait` cannot exit on state alone — it exits on the hold, and what it
// prints is the record the hold already carries: the attention text when there is a submitter session
// to notify, and the hold's own reason when there is not (no session ⇒ `attention` is null).
function holdTextOf(job) {
  const attention = job && job.attention ? job.attention : null;
  const text = attention ? S.attentionLib.attentionText(attention) : '';
  if (text) return text;
  const reason = job && job.hold ? job.hold.reason : null;
  return `job ${job ? job.id : '?'} is held${reason ? ` (${reason})` : ''}`;
}

// What a MIRROR
// keeps of the INTEGRATOR's hold — the `forwarded.remoteHold` record `lib/landing/forward.js` writes
// back onto its own job, and the `{base, targetRef}` the held job's author has to merge. The
// module that WRITES a hold is the module that says what one CARRIES, so the mirror's copy is built
// from the same fields the holder wrote and the two can never drift. `reason`/`paths`/`base` are
// always present (they were before this); `targetRef` only when the integrator's hold names one, so a
// hold written by an older binary — or a `gate_failed`/`known_red` hold, which names no conflict —
// yields the EXACT `{reason, paths, base}` it always did. The mirror cannot build this itself: the
// base is the INTEGRATOR's tip and nothing on the mirror's box resolves it (that is what the hand-off is for).
//
// Pure, and it lives HERE rather than beside its caller (`lib/landing/forward.js`) because that file
// is at its file-size freeze and each of its call sites must stay ONE line.
function remoteHoldCarry(hold) {
  const src = hold && typeof hold === 'object' ? hold : {};
  const carried = {
    reason: src.reason,
    paths: Array.isArray(src.paths) ? src.paths : [],
    base: src.base || null,
  };
  if (typeof src.targetRef === 'string' && src.targetRef) carried.targetRef = src.targetRef;
  // The two facts a `gate_failed`/`known_red` hold names that the mirror's own
  // reader needs too — the failing names and the gate log — so its status cell and its notice can say
  // WHAT failed. Omitted (never `null`-padded) when the integrator's hold names them not, so a conflict
  // hold keeps the exact `{reason, paths, base, targetRef}` shape it always had and every existing
  // reader stays byte-identical. (The integrator's identity rides `forwarded.integrator`/`integratorJobId`
  // already — see `syncForwardedOnce` — not this record.)
  if (Array.isArray(src.failing) && src.failing.length) carried.failing = src.failing.map(String);
  if (typeof src.log === 'string' && src.log) carried.log = src.log;
  return carried;
}

function sessionOf(job) {
  return job && job.submittedBy && job.submittedBy.session ? job.submittedBy.session : null;
}

// WHO owns the session a
// notice is addressed to. A notice is only ever raised on the box that OWNS the target session — the
// incident's card was addressed to `job.submittedBy.session` of a job that had been FORWARDED here
// from another box, and that session lived on the forwarding box, where the target was not alive:
// the integrator's own drain settled it `target_gone` 2.4 s after the card was raised, and the 24 h
// park proceeded blind. A landing attention whose target is not local is a bug, not a delivery
// failure, so this is the test every notice-raising path must make first.
//
// The one signal a JOB FILE carries about it is `forwarded.from` — the box that forwarded it
// (`lib/landing/forward.js#cmdImport`), beside `forwarded.session`, which IS `submittedBy.session`:
// the session was resolved on the forwarding box (`CTM_SESSION_ID` there), so on this box it names a
// session this box does not own. A mirror's own job carries `forwarded` WITHOUT `from`
// (`{integrator, integratorJobId}`), and a local job carries no `forwarded` at all — both are local.
//
// Pure, and exported so the sweep that DELIVERS the escalation (`lib/program/attention-sweeps.js`)
// reads the same rule the holder wrote the record with.
//
// `forwarded.from` alone is not the whole fact — it names
// the box that forwarded the job, and when a CLONE ON THIS MACHINE carries that box id the session it
// names is local after all. That is this box's own mirror: a lane submits to a mirror checkout,
// the mirror forwards to the integrator checkout beside it on the SAME machine, and `forwarded.from`
// is the mirror's own id — two boxes by id, one machine by fact. Only the CTM side can read that fact
// (the landing runner has no session map), so the delivering sweep hands the ids it resolved with an
// existing box-id helper (`lib/program/hold-propagate.js#localBoxId`) in as `selfBoxIds`.
// Absent/empty (the holder's own call, and any caller without the fact) is the original answer: a
// non-empty `forwarded.from` is another box's session, and nothing here is hard-coded — the ids come
// from the caller.
function noticeTargetIsLocal(job, selfBoxIds = null) {
  const forwarded = job && job.forwarded && typeof job.forwarded === 'object' ? job.forwarded : null;
  if (!forwarded) return true;
  const from = typeof forwarded.from === 'string' ? forwarded.from.trim() : '';
  if (!from) return true;
  if (selfBoxIds) {
    const owned = typeof selfBoxIds.has === 'function' ? selfBoxIds.has(from) : (Array.isArray(selfBoxIds) && selfBoxIds.includes(from));
    if (owned) return true;
  }
  return false;
}

// THE QUEUE-OWNED RETRY — the whole mechanism, in one place.
//
// A queue-owned job (`isQueueOwned`) is nobody's to fix, so a `gate_failed` hold on it must not be a
// dead end. Two facts ride on the JOB (never on the hold — `releaseHoldLocked` DELETES the hold, and
// these are exactly what has to survive it), under `job.queueOwnedRetry = { tips, fixRequestId }`:
//
//   * `tips` — one entry per DISTINCT target tip this job has now failed admission on. The queue tick
//     compares the tip it is about to run against (`takeNextBatch`'s `targetTip`) with this list: a tip
//     NOT in it means main MOVED since the failure, so the hold is stale evidence and is released
//     (`releaseQueueOwned`, `how: 'target_moved'`). That release is what the failure was
//     missing: without it a stale hold outlives the tip it was taken against.
//   * `fixRequestId` — the id of the ONE fix request the queue opened for the job. Null until
//     the failure has persisted across two DISTINCT tips, and never a second request after that.
//
// The record is written where the hold is (`holdJobLocked`), so a job can never be held without the
// queue remembering which tip held it. These are module-level (not closures) so the holder factory
// stays inside its function-size budget; each takes exactly what it needs.

// Read the record back off a job, defensively: a hand-edited or older job file has none, and
// neither a missing record nor a malformed one may throw in the middle of writing a hold.
function queueOwnedRetryOf(job) {
  const record = job && job.queueOwnedRetry && typeof job.queueOwnedRetry === 'object' ? job.queueOwnedRetry : null;
  const tips = record && Array.isArray(record.tips) ? record.tips.map(String).filter(Boolean) : [];
  const fixRequestId = record && record.fixRequestId ? String(record.fixRequestId) : null;
  return { tips, fixRequestId };
}

// The tip a failed admission ran against. The caller's own `targetTip` when it names one
// (`holdJobLocked`'s option; the runner's admission EJECTED path has the batch's tip); otherwise the
// CURRENT `refs/heads/<target>`, read through the injected `lib/landing/git.js#revParseOrNull` — the
// same reader every other landing module uses, never a new synchronous fs call here. `null` — no reader
// injected, no repository, an unknown ref — records NO tip, and a job whose ledger is empty is released
// by the first take that NAMES a tip (see `releaseQueueOwned`: the ledger cannot vouch for what it
// failed against, and this queue's rule for an unknown base is to RUN the job, never to park it
// forever — `heldByTargetMove`). It costs at most one re-run: that failure writes the tip.
function queueOwnedTargetTip(root, job, explicit, revParseOrNull) {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  if (typeof revParseOrNull !== 'function') return null;
  try {
    return revParseOrNull(root, `refs/heads/${(job && job.target) || 'main'}`) || null;
  } catch (error) {
    /* HANDLE: an unreadable ref is "no tip" — the hold is still correct, it just carries no retry tip */
    void error;
    return null;
  }
}

// The units a `fix_forward` request names, built from `hold.failing` in the SAME shape
// `lib/landing/failure-attribution.js#unitsFromFailure` mints, so `fix-request.js#unitKey` derives a
// stable identity from it. A failing TEST file (a path, no whitespace) is `kind: 'test'` — the unit a
// fixer opens; anything else (a lint COMMAND, e.g. `ledger-driver-lint`) is `kind: 'lint'`. The request
// is `fix_forward`, never `code_red`, so `namesNothingActionable`'s refusal cannot drop it whatever
// the kinds are. A hold that named nothing still gets ONE job-scoped unit: the request id is
// `sha256(kind + '\n' + sorted unit keys)`, so an empty list would be the same id for every job.
function queueOwnedFixUnits(failing, id) {
  const entries = (Array.isArray(failing) ? failing : []).map(String).filter(Boolean);
  const units = entries.map((entry) => (
    !/\s/.test(entry) && /\.(?:[cm]?[jt]s|jsx|tsx)$/.test(entry)
      ? { kind: 'test', identityKey: `test\u0000\u0000${entry}`, phase: '', file: entry, cases: [], paths: [entry] }
      : { kind: 'lint', identityKey: `lint\u0000\u0000${entry}`, phase: '', file: null, cases: [], paths: [] }
  ));
  if (!units.length) {
    const key = `queue_job_held:${id}`;
    units.push({ kind: 'lint', identityKey: `lint\u0000\u0000${key}`, phase: '', file: null, cases: [], paths: [] });
  }
  return units;
}

// The configuration point, published on the queue facade (`queue.setQueueOwnedSeams`). A key this
// object does not own is ignored, and a non-function value is ignored too — `null` is the one accepted
// non-function, and it CLEARS a seam (a test file resets in `after()`). Returns the live holder.
function setQueueOwnedSeams(seams) {
  if (!seams || typeof seams !== 'object') return S.queueOwnedSeams;
  for (const name of Object.keys(S.queueOwnedSeams)) {
    if (!Object.prototype.hasOwnProperty.call(seams, name)) continue;
    const value = seams[name];
    if (value !== null && typeof value !== 'function') continue;
    S.queueOwnedSeams[name] = value;
  }
  return S.queueOwnedSeams;
}

// An EXPLICIT factory dep always wins — that is how the focused tests inject a stub — and only an
// ABSENT one (`undefined`) falls through to the late-bound seam above. `null` is therefore an explicit
// "no writer / no reader", which is the shape the unwired-writer test injects.
function queueOwnedSeam(explicit, name) {
  return explicit === undefined ? S.queueOwnedSeams[name] : explicit;
}

// The record for the hold being written. Extends the carried tips with THIS failure's tip
// (deduplicated) and — the moment that reaches two DISTINCT tips — opens the ONE fix request the queue
// will ever open for this job, storing its id so a third tip writes no second request. The request is
// `{kind: 'fix_forward', reason: 'queue_job_held', culpritJobId}`; `fix_forward` is deliberately an
// EXISTING kind the CTM fixer tick already serves, so no restart is needed for it.
//
// `deps.writeFixRequest` is the injected writer. WHEN IT IS ABSENT the escalation is RECORDED on the
// job's metrics instead of being lost — see the note at the call site in `queue/init/01.js`.
function queueOwnedRetryFor(root, job, id, failing, explicitTip, deps = {}) {
  const { revParseOrNull = null, writeFixRequest = null, appendMetric = null, nowIso = null, fixRequest = true } = deps;
  const prior = queueOwnedRetryOf(job);
  const tip = queueOwnedTargetTip(root, job, explicitTip, revParseOrNull);
  const tips = prior.tips.slice();
  if (tip && !tips.includes(tip)) tips.push(tip);
  const retry = { tips, fixRequestId: prior.fixRequestId };
  // An ADOPTED job's hold is written BEFORE adoption can be judged (the rule reads `hold.since`, which
  // this write is only now setting), so the caller decides whether the ONE request is due — `fixRequest`
  // is false for a job that is neither queue-owned nor has already shown an adoptable `gate_failed` hold
  // (a prior retry tip). Everything else about the request — its kind, its units, its once-only latch —
  // is unchanged.
  if (tips.length < 2 || retry.fixRequestId || fixRequest === false) return retry;
  if (typeof writeFixRequest !== 'function') {
    if (typeof appendMetric === 'function' && typeof nowIso === 'function') {
      appendMetric(root, {
        contract: 1,
        jobId: id,
        reason: 'queue_owned_fix_request_unwired',
        at: nowIso(),
        culpritJobId: id,
        tips: tips.slice(),
      });
    }
    return retry;
  }
  const written = writeFixRequest(root, {
    kind: 'fix_forward',
    reason: 'queue_job_held',
    culpritJobId: id,
    units: queueOwnedFixUnits(failing, id),
  });
  if (written && written.id) retry.fixRequestId = String(written.id);
  return retry;
}
exports.isHeld = isHeld;
exports.isRunnableJob = isRunnableJob;
exports.isQueueOwned = isQueueOwned;
// The adoption arm beside `isQueueOwned`, plus its two switches. The
// predicate is pure, so it is exported for its unit test and read by the release/retry path only.
exports.ADOPTABLE_REASONS = ADOPTABLE_REASONS;
exports.ADOPT_WHYS = ADOPT_WHYS;
exports.adoptionEnabled = adoptionEnabled;
exports.adoptHoldMs = adoptHoldMs;
exports.isAdopted = isAdopted;
exports.isQueueOwnedOrAdopted = isQueueOwnedOrAdopted;
exports.conflictFirstSince = conflictFirstSince;
exports.conflictFirstAttempt = conflictFirstAttempt;
// The conflict-hold adoption arm — its
// predicate (pure, exported for its truth-table test) and the per-tick sweep that re-merges and either
// releases or fails. Exported so the tick's aggregator in `02-queue-owned-2.js` and the tests share one
// implementation.
exports.CONFLICT_ADOPTED_RETIP = CONFLICT_ADOPTED_RETIP;
exports.CONFLICT_UNRESOLVABLE = CONFLICT_UNRESOLVABLE;
exports.isConflictAdopted = isConflictAdopted;
exports.releaseAdoptedConflictHolds = releaseAdoptedConflictHolds;
exports.escalationReasonOf = escalationReasonOf;
exports.holdEscalatedFor = holdEscalatedFor;
exports.heldConflictOf = heldConflictOf;
exports.formatAge = formatAge;
exports.holdText = holdText;
exports.previewSignature = previewSignature;
exports.holdTextOf = holdTextOf;
exports.remoteHoldCarry = remoteHoldCarry;
exports.sessionOf = sessionOf;
exports.noticeTargetIsLocal = noticeTargetIsLocal;
exports.queueOwnedRetryOf = queueOwnedRetryOf;
exports.queueOwnedTargetTip = queueOwnedTargetTip;
exports.queueOwnedFixUnits = queueOwnedFixUnits;
exports.setQueueOwnedSeams = setQueueOwnedSeams;
exports.queueOwnedSeam = queueOwnedSeam;
exports.queueOwnedRetryFor = queueOwnedRetryFor;
