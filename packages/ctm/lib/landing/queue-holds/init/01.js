'use strict';
const S = require('../state');
const queueOwned = require('../parts/01-queue-owned');
const queueOwned2 = require('../parts/02-queue-owned-2');
const PARKED_STATE = 'parked_conflict';
const HOLD_REASON_QUARANTINE_RELEASE = 'quarantine_release_unvalidated';
const HOLD_REASON_REVERT_PENDING = 'revert_pending';


// The LANDING holder — the
// half of the attention contract that decides "this queued job is not runnable until its submitter
// acts, and here is what the submitter has to do".
//
// WHY THIS MODULE EXISTS. A job conflicted with main, the train builder
// wrote it back to `queued` (`batch-runner.js`, the silent requeue), it was skipped every round for
// 5+ hours and nobody told the submitting session. Today's only "hold" mechanisms (base_broken,
// gate_inconclusive) are about MAIN being unready, not about the submitter having work to do. The
// contract is: held, not killed — the job keeps its place in `readQueue().order` (the sort key is id
// plus priority, queue.js), it is simply not runnable (`!isHeld(job)` in the runnable filter), and
// its holder writes `job.hold` + `job.attention` into the JOB FILE.
//
// This module writes only. Delivery is CTM's (`lib/program/events.js#raiseAttention`, reading
// changed job files on the router tick), because the landing runner runs with no CTM beside it. That
// is why hold/release write `job.attention` (the record) rather than calling anything.
//
// NO CYCLE, BY CONSTRUCTION. `queue.js` owns the facade and requires THIS module; therefore this
// module must never require `./queue` back — not even lazily, because `../../tools/dependency-lint.js`
// counts a require edge statically. Everything it needs from the queue is INJECTED: `createQueueHolds`
// below is called exactly once by `queue.js`, the same "each factory is called once, dependencies
// named explicitly" rule as `queue-batches.js` / `queue-priority.js` / `queue-read-models.js`. Every
// other caller (the runner, the eventual controller, `bin/land.js`) reaches these functions through
// `queue.*`, never through this file.
//
// Note on the mutex: the public `holdJob`/`releaseHold`/`markHoldEscalated` take `deps.withMutex`
// (the SAME mutex `queue.js` uses) and the `*Locked` variants do not — exactly the `finishJob` /
// `finishJobLocked` split, because `state.withMutex` is NOT re-entrant and `retipQueuedJob` /
// `ejectMembers` already hold it when they call in.


S.attentionLib = require('../../../attention');
S.trustedRepos = require('../../../trusted-repos');
// The conflict hold's `next_step` names the base oid and tells the truth about fetching
// it — the remedy sentence comes from the ONE remedy table, never a second copy here.
{ const __split_t = require('../../remedies'); S.conflictRemedy = __split_t.conflictRemedy; }
// The fence hold's own re-measurement (see `releaseFenceHolds`) needs `./git` for the
// walk and the ONE refusal rule for the verdict. `./git` is a leaf and is required here; the refusal rule
// is NOT. Requiring it from this module — eagerly OR lazily, the test-reach graph counts both — put
// `quarantine-release-admission` and `./gate`'s whole closure in reach of every test that reaches this
// file, which pushed the hub count over its ceiling (185 > 149); re-deriving the rule here instead is the
// drift this module's header forbids. It is a LATE-BOUND SEAM like `writeFixRequest`/`stillRed` below:
// `releaseFenceHolds` reads `deps.refusalForMember`, and with no seam wired it re-evaluates NOTHING —
// which is not a silent pass, it is simply no re-evaluation (the hold stands, exactly as before the sweep).
{ const __split_t = require('../../git'); S.runGitRaw = __split_t.runGitRaw; S.mergeTree = __split_t.mergeTree; }
{ const __split_t = require('../../state'); S.mutexHoldWriters = __split_t.mutexHoldWriters; }
// The ONE "give a start back" helper (`02-main-red.js#refundedStarts`).
{ const __split_t = require('../../queue/parts/02-main-red'); S.refundedStarts = __split_t.refundedStarts; }

// The state a conflict hold NOBODY acted on
// reaches — terminal for the queue (the runner never picks it, `queue.json` drops it) but not an
// answer: `land status` lists it and a later `land submit` RESUMES it.

S.HOUR_MS = 60 * 60 * 1000;

// The hold a member gets when the QUARANTINE RELEASE FENCE
// (`../../bin/quarantine-release-guard.js`) refuses it BEFORE it lands — its own range releases a
// quarantine-ledger entry whose add commit the fence (`refs/landing/validated/main`, V) has not proved
// yet. It is NOT a gate failure (no gate ran, and nothing about the tree is red), so it gets its own
// reason and its own sentence: what the submitter waits for is a verifier PASS, and what a maintainer
// can say instead is the override trailer.

// The hold a later submission of a branch gets when an EARLIER commit of it was auto-reverted
// and the new landing still carries the reverted commits (so landing it keeps them reverted — not a gate
// failure: nothing is red and no gate ran). Rule: `lib/landing/revert-pending-admission.js`.

// The fence itself, spelled for the hold's own sentence. NOT required from the guard module: this module
// is loaded by every queue boot, including the landing runtime pin, where the repo-root `bin/` is absent
// (`gate.js#loadReleaseGuard` states the same constraint for its own edge).


// The one sentence every hold reason shares — the work is not lost, it resumes where it
// already is.


// THE INJECTED SEAMS, LATE-BOUND. The things this module may not `require` — the
// fix-request writer, the "is this quarantined test still red?" reader, and the ONE
// release-fence refusal rule — are handed in from OUTSIDE the queue load graph
// (`lib/landing/queue-owned-policy.js` / the runner's own boot, both of which already reach those
// modules). They are read at CALL time, not at factory time, so a process that configures them after
// the queue is built (every production boot) and a process that never configures them at all (a bare
// test, a tool) both behave: unconfigured, the fix request is recorded as the unwired metric it always
// was, a quarantine hold is released on the tip move exactly as before, and the release-fence
// hold is never re-evaluated (it stands).
//
// `holdPredatesRunnerCode` is the release fence's SECOND rule, and the same shape: the
// predicate "the code that took this hold is not the code this runner carries" is
// `runner-code.js#shouldHandOff`, a module this one may not reach (it pulls `runtime-pin` -> the gate
// closure into every test that reaches the queue), so the caller hands the ANSWER in. Unwired, the code
// arm is simply absent: a fence hold is re-measured on the V move alone, exactly as before.
S.queueOwnedSeams = { writeFixRequest: null, stillRed: null, refusalForMember: null, releaseGuardAvailable: null, revertPendingFor: null, holdPredatesRunnerCode: null };

// ── The THIRD automatic release — the quarantine release fence's own ───────────────────
//
// A set of jobs sat held `quarantine_release_unvalidated` with the runner idle; two
// each carried
// `hold.quarantineRelease.entries: []` — a hold that named nothing and could never be cleared by the very
// thing it waited for. `isHeld` keeps a held job out of the runnable filter (`queue-batches.js`) and
// neither earlier sweep is for this reason, so `refuseUnvalidated`'s hold was a one-way door: only a
// re-submit or `land release` reopened it. Two independent defects fed it (both fixed with this sweep):
// `gate.releaseFenceRefusal` reported only the V-rule arm's rows, so an export-layout,
// whole-file-receipt or fix-revert refusal came back NAMING NOTHING; and the guard attributed a
// MERGE's second-parent (the target's) changes to the submitting branch, inventing findings out of the
// target's own releases.
//
// THE RULE, in the order the sweep applies it. (1) A job whose release has ALREADY HAPPENED — its tip
// changes nothing outside the quarantine ledgers and those ledgers already carry the target's own
// content — is retired as superseded: there is no work left to run, and releasing it would only draw a
// no-op commit. (2) Otherwise the hold is a stale CLAIM — about an older V, or about older CODE — so it
// is re-measured (`refusalForMember` against today's V and target) and released the moment nothing is
// refused (`how: 'fence_cleared'` — the shape `releaseQueueOwned` writes for `target_moved`). (3) A hold
// whose entry list is EMPTY names nothing to wait for and can never be cleared by V, so it is released
// too (see `refuseUnvalidated`).
//
// THE VERDICT IS A FUNCTION OF (CODE, V), NOT OF V ALONE. Arm (2) used to fire only
// when V moved, which was wrong: `gate.js#loadReleaseGuard` loads the guard with a LAZY `require`, so a fix
// to `tools/quarantine-release-guard.js` changes what the fence refuses while V stands still.
// A fix landed on main and an older runner kept BOTH its admission and this
// sweep refusing a release the CURRENT guard accepts — V had not moved, so nothing re-measured, and the
// hold stood until V eventually did. The hold now records the CODE that wrote it (`job.runnerCodeRev`, the
// take's own field) and the sweep re-measures when the runner's code fingerprint says the job was taken by
// a different revision — the same predicate (`runner-code.js#shouldHandOff`) that makes the runner hand
// off, taken as a seam (`holdPredatesRunnerCode`) so this module keeps no edge to it.
//
// CHEAP. The re-measure runs only for a hold whose recorded `quarantineRelease.v` differs from today's V
// (or that recorded none) or whose recorded runner code is not this runner's — one `rev-parse` (plus, on
// the code arm only, one fingerprint read) per fence-held job while neither moved. It runs from
// `releaseQueueOwnedHoldsLocked`'s caller — inside `takeNextBatch`'s existing mutex, beside the trust pair
// and the queue-owned sweep — which is what keeps every unowned file untouched. Its outcome is deliberately
// kept OUT of that caller's return value: that count is the queue-owned `gate_failed` one, which existing
// tests and callers read as "cleared by a target move", and a fence release is a different fact about a
// different reason.



// ── The FOURTH automatic release — the revert-pending hold's own ───────────────
//
// The rule lives in `lib/landing/revert-pending-admission.js`; this is only the RELEASE half, spelled
// here because this module may not require that one (test-reach hub budget), so the rule arrives through
// the seam — and with no seam wired this pass re-evaluates NOTHING. Without it the hold is a one-way door
// (a held job is never drawn, so nothing re-measures it): it runs from `releaseQueueOwnedHoldsLocked`.


S.__module.exports = {
  createQueueHolds: queueOwned2.createQueueHolds,
  // The functions that need no queue state: plain predicates and formatters, safe for any module to
  // require (the ETA, CTM's sweep and the parked-cell renderer all do).
  isHeld: queueOwned.isHeld,
  isRunnableJob: queueOwned.isRunnableJob,
  // "the queue submitted this, nobody else did" — the one predicate
  // that decides whether a `gate_failed` hold may be released by a target move instead of by a person.
  isQueueOwned: queueOwned.isQueueOwned,
  // The ADOPTION arm beside `isQueueOwned` and its two switches —
  // exported together so the release/retry paths and the truth table read ONE copy. `isQueueOwned`
  // itself is unchanged: a session that cannot act does NOT make a job queue-owned, it makes its
  // escalated `gate_failed` hold adoptable once it ages past `LAND_ADOPT_HOLD_MS` (default 30 min).
  isAdopted: queueOwned.isAdopted,
  isQueueOwnedOrAdopted: queueOwned.isQueueOwnedOrAdopted,
  adoptionEnabled: queueOwned.adoptionEnabled,
  adoptHoldMs: queueOwned.adoptHoldMs,
  ADOPTABLE_REASONS: queueOwned.ADOPTABLE_REASONS,
  ADOPT_WHYS: queueOwned.ADOPT_WHYS,
  // The late-bound configuration point for the things this module may not require
  // (`lib/landing/queue-owned-policy.js#configureQueueOwned`, plus the runner's own boot for the
  // release-fence refusal rule). Module state, so it is exported here rather than on the factory.
  setQueueOwnedSeams: queueOwned.setQueueOwnedSeams,
  conflictFirstSince: queueOwned.conflictFirstSince,
  // The write-once attempt clock and the per-reason escalation rule — the reader
  // half of the writer pair (`holdJobLocked` / `markHoldEscalated`) in this module, so the resolver and
  // the hold cannot drift on either.
  conflictFirstAttempt: queueOwned.conflictFirstAttempt,
  holdEscalatedFor: queueOwned.holdEscalatedFor,
  // The conflict-hold ADOPTION arm — the
  // rule applied to a `conflict` hold, with the SAME switches (`adoptionEnabled`/`adoptHoldMs`) and the
  // SAME `ADOPT_WHYS`. `isConflictAdopted` is the pure predicate (exported for its truth-table test);
  // `releaseAdoptedConflictHolds` is the per-tick sweep (re-merge, then release-or-fail), exported the
  // same way `releaseFenceHolds`/`releaseRevertPendingHolds` are so its own test can drive it with the
  // queue's own writers on a scratch root.
  isConflictAdopted: queueOwned.isConflictAdopted,
  releaseAdoptedConflictHolds: queueOwned.releaseAdoptedConflictHolds,
  CONFLICT_ADOPTED_RETIP: queueOwned.CONFLICT_ADOPTED_RETIP,
  CONFLICT_UNRESOLVABLE: queueOwned.CONFLICT_UNRESOLVABLE,
  // The hold's own view of a conflict — "the hold is what starts the resolution". Read by
  // the resolver (lib/landing/conflict-resolve.js) and by the CTM sweep that drives the attempt.
  heldConflictOf: queueOwned.heldConflictOf,
  formatAge: queueOwned.formatAge,
  PARKED_STATE,
  holdTextOf: queueOwned.holdTextOf,
  holdText: queueOwned.holdText, // pure: the per-reason sentence (exported for its unit test)
  // The release-fence hold reason, next to the other reason constants
  // (`PARKED_STATE` above), so the refuser (`lib/landing/quarantine-release-admission.js`) and the text
  // table cannot drift on the one string that joins them.
  HOLD_REASON_QUARANTINE_RELEASE,
  // The later-submission hold reason, next to the fence's, so the refuser cannot drift on it.
  HOLD_REASON_REVERT_PENDING,
  // the revert-pending hold's automatic release — exported the same way `releaseFenceHolds`
  // is, so its own test can drive it with the queue's writers on a scratch root.
  releaseRevertPendingHolds: queueOwned2.releaseRevertPendingHolds,
  // The automatic release for a hold of that reason — exported the same way
  // `releaseQueueOwned`'s locked half is reachable through the facade, and so its own test can drive it
  // with the queue's writers on a scratch root (see `tests/landing-holds.test.js`).
  releaseFenceHolds: queueOwned2.releaseFenceHolds,
  previewSignature: queueOwned.previewSignature,
  // The ONE builder for what a MIRROR keeps of the integrator's hold
  // (`forwarded.remoteHold`) — pure, exported so `lib/landing/forward.js` can call it in one line.
  remoteHoldCarry: queueOwned.remoteHoldCarry,
  // The locality rule every notice-raising path makes first — the holder writes the record
  // with it and `lib/program/attention-sweeps.js` reads the same one to decide where the escalation
  // goes. ONE copy, so the writer and the deliverer cannot disagree. The rule takes the
  // caller's own box ids as its second argument, and the sweep rebuilds + delivers the notice for a job
  // forwarded from this machine's own mirror (`holdNoticeOf` below) — the same builder, one id.
  noticeTargetIsLocal: queueOwned.noticeTargetIsLocal,
  // Rebuild the notice a hold requests, from the hold record, for a raiser that holds
  // the box-id fact — the holder's own `buildHoldAttention`, so text and deterministic id cannot drift.
  holdNoticeOf: queueOwned2.holdNoticeOf,
  // The MIRROR's own raiser — the notice for a job whose work is HELD on the integrator
  // (`forwarded.remoteHold`), addressed to this box's session and built by the same `buildHoldAttention`
  // so its shape and deterministic id cannot drift from a native hold's.
  remoteHoldNoticeOf: queueOwned2.remoteHoldNoticeOf,
};