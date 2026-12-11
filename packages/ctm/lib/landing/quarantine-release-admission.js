'use strict';
// The PRE-LANDING half of the quarantine release fence.
//
// WHY IT IS HERE AND NOT ONLY IN `gate.js`. The fence has one call site per phase:
//   1. the commit-msg hook (`tools/check-isolated-commit/parts/01-is-freeze.js#releaseFence`) refuses a
//      STAGED release -- the phase where the message and the staged list are both visible;
//   2. the queue's SWEEP (`lib/landing/auto-quarantine.js#releaseExecute`) never BUILDS a release commit
//      the fence would reject;
//   3. and this one: merge-first ADMISSION, which is the ONLY path that lands a merge train with no gate
//      run at all.
//
// The third is why `gate.runGate` alone was not enough. Under land-first `testsEnabled()` is off, so
// admission runs neither the lint pass nor the combination test pass, and `mergedTreeTests` never calls
// the gate: `runGate` is reached only by the POST-MERGE VERIFIER (`merge-first.js`, the `kind: 'verifier'`
// run). A refusal THERE is far too late -- the train has already moved the target, so the release has
// landed, the verify is marked FAIL with a NON-TEST reason, and since a FAIL never advances
// `refs/landing/validated/main` (V), V can never move past that release. Every later legitimate release
// then deadlocks behind it: the same damage the order exists to prevent, one step later.
//
// So the fence runs BEFORE the CAS that moves the target (`train.landTrain`, reached from
// `landTrainMembers`), unconditionally -- it does not depend on `testsEnabled`, on land-first, or on
// whether admission's lint pass ran. A member whose own range releases an entry the fence has not proved
// is REFUSED ALONE: it is held in place (it keeps its queue position and its session is told why), while
// every OTHER member of the draw lands exactly as it would have. It is also cleared by a re-submit
// (`retipQueuedJob` releases any hold, in place) or by `land release`, and the very next admission
// measures the release again, on a V that has moved by then.
//
// Jobs held with no way out: the hold is no longer a one-way door. A held
// job is never drawn (`isHeld` sits in the runnable filter, `queue-batches.js`) and neither early sweep
// was for this reason, so a bare refusal parked a job forever even after V passed it. The fence now owns
// a THIRD automatic sweep -- `queue-holds.js#releaseFenceHolds`, run from `releaseQueueOwnedHoldsLocked`
// on every drain -- which RE-MEASURES every fence-held job against the CURRENT V and
// releases it (`how: 'fence_cleared'`) as soon as the refusal is gone, and which retires a job whose
// release has simply happened elsewhere (all its named rows already gone from the target, and no other
// change on its tip) through the queue's own `superseded` terminal. The gate-first path needs no
// separate hook here: a gate-first
// train really does run `gate.runGate`, which keeps the fence -- only the VERIFIER opts out of it
// (`gate.wantsReleaseFence`).
//
// The rule is NOT reimplemented here. The decision is `gate.releaseFenceRefusal`, i.e. the ONE shared
// module `tools/quarantine-release-guard.js#checkQuarantineReleaseRange` -- the same code the hook and the
// sweep use, over this member's own range.

const { runGitRaw } = require('./git');
// The re-cut memo writer. Pure file state (`./state` only),
// so there is no cycle and no load-time reach into the queue.
const releaseRefusals = require('./release-refusals');

// The typed refusal reason, spelled once. The admission row carries it VERBATIM (the same string
// `gate.runGate` sets on its verdict reason), so a reader can join the two halves on one value.
const REASON = 'quarantine_release_unvalidated';

// The merge base of the target and the member's tip, or null when this checkout cannot measure one.
//
// `refs/heads/<target>` is the spelling the queue's own refusals use (`submit.js#branchRef`); the plain
// name is a fallback for a checkout where the target is only a remote-tracking ref.
function mergeBase(cwd, target, tip) {
  for (const ref of [`refs/heads/${target}`, target]) {
    const res = runGitRaw(cwd, ['merge-base', ref, tip]);
    const sha = res.status === 0 ? res.stdout.trim() : '';
    if (sha) return sha;
  }
  return null;
}

// The member's OWN range: the merge base of the target branch and the member's tip (so a member that has
// merged the target in is measured on the commits IT adds, never on the target's own history), walked to
// the tip by the shared range code -- one commit at a time against its own first parent, so a release
// that arrived inside the member's merge commit is seen exactly as the gate sees it.
function memberRange(cwd, target, tip) {
  if (!cwd || !tip) return null;
  const base = mergeBase(cwd, target, tip);
  return base ? { base, train: tip } : null;
}

/**
 * The refusal for ONE member, or `{}` when there is nothing to say.
 *
 *   - `base`        the member's merge base with the target (the range the fence read),
 *   - `reason`      the full refusal text (`refusalText`, shared with the hook and the sweep),
 *   - `ledgers`     the quarantine-ledger paths the refusal named, so the hold can name the file,
 *   - `entries`     the `{ledger}: {file} :: {test}` rows it named, and
 *   - `validated`   V, the sha the fence stood on, so the hold's own sentence can NAME it,
 *   - `unmeasured`  set (with no `reason`) when the member's range cannot be measured in this checkout.
 *
 * A range that cannot be measured is not a refusal -- and it is not a silent pass either: the caller
 * reports it (`refuseUnvalidated`).
 */
function refusalForMember({ cwd, target = 'main', tip } = {}) {
  const range = memberRange(cwd, target, tip);
  if (!range) return { unmeasured: true };
  const gate = require('./gate'); // lazy: gate.js owns the ONE fence surface (and its runtime-pin notice)
  const refusal = gate.releaseFenceRefusal(cwd, { ...range, target });
  if (!refusal) return { base: range.base };
  return {
    base: range.base,
    reason: refusal.reason,
    ledgers: refusal.ledgers || [],
    entries: refusal.entries || [],
    // The same rows as STRUCTURED identities, which the re-cut needs to compare
    // against the job's own `quarantineOf.removed`. Additive: the hold still reads `entries` verbatim.
    rows: refusalRows(refusal.entries),
    validated: refusal.validated || null,
  };
}

// The refusal's rows as `{ ledger, file, test }`. `gate.releaseFenceRefusal` folds the guard's findings
// into display strings of exactly the form `<ledger>: <file> :: <test>` (the only form the hold's own
// sentence needs); the re-cut needs the identity apart, so it is read back here. A string with no ` :: `
// identity is a fix-revert sentence and contributes no row; a row this cannot parse simply never matches a
// job row, so the re-cut declines and the HOLD stands — the safe direction.
function refusalRows(entries) {
  const rows = [];
  for (const text of Array.isArray(entries) ? entries : []) {
    if (typeof text !== 'string') continue;
    const dot = text.indexOf(' :: ');
    if (dot === -1) continue;
    const sep = text.indexOf(': ');
    if (sep === -1 || sep > dot) continue;
    rows.push({ ledger: text.slice(0, sep), file: text.slice(sep + 2, dot), test: text.slice(dot + 4) });
  }
  return rows;
}

// The RE-CUT's rows, or `null` when this refusal must keep
// today's HOLD.
//
// It returns the refused rows only when the job is a RELEASE (`quarantineOf.release === true`) and the
// refusal names a STRICT SUBSET (at least one row, fewer than the job removes) of the rows this job
// removes, all in the job's OWN ledger. `null` — HOLD — for anything else: a refusal covering every row
// (nothing would be left to release), a row this job does not remove, a row in another ledger, or a
// duplicate identity. A session-owned release never reaches here at all (`isQueueOwned`).
function recutRowsFor(refusal, job) {
  const of = job && job.quarantineOf;
  if (!of || of.release !== true || !Array.isArray(of.removed) || !of.removed.length) return null;
  const removed = new Set(of.removed.map((entry) => `${entry.file}\t${entry.test}`));
  const rows = Array.isArray(refusal.rows) ? refusal.rows : [];
  if (!rows.length || rows.length >= removed.size) return null;
  const seen = new Set();
  for (const row of rows) {
    if (!row || row.ledger !== of.ledger) return null;
    const key = `${row.file}\t${row.test}`;
    if (!removed.has(key) || seen.has(key)) return null;
    seen.add(key);
  }
  return rows.map((row) => ({ file: row.file, test: row.test }));
}

// Refuse ONE member: the queue's ONE holder (`queue.holdJob`) keeps it queued, in place, with the refusal
// text as the command its submitter is shown -- the same disposition `merge-first.js#eject` gives a member
// the lint pass blamed, and for the same reason (the work is not lost, it resumes where it already is).
//
// The hold reason is the fence's OWN
// (`queueHolds.HOLD_REASON_QUARANTINE_RELEASE`), never `gate_failed` -- no gate ran and nothing about the
// tree is red, so the gate sentence would tell the submitter to fix a failure that does not exist. The
// fence's own sentence names the entries and V and the two real ways out (wait for the verifier PASS, or
// the owner's override trailer). The TYPED reason still rides the admission row below, and
// the refusal text -- which carries it -- is the `rerun` line.
//
// A `kind: 'sync'` publish job is never held (the holder's own rule: a publish job has no submitter to act
// on a hold) and a terminal job is left alone; in both cases the member is still not admitted here.
function holdMember({ ctx, member, refusal }) {
  return require('./queue').holdJob(ctx.root, member.id, {
    // The reason constant from the module that owns the text table, so the writer and the sentence cannot
    // drift on the one string that joins them.
    reason: require('./queue-holds').HOLD_REASON_QUARANTINE_RELEASE,
    base: refusal.base,
    // The refusal ends a take that produced NO verdict about this member's own
    // code — nothing was gated, the release is simply not behind the fence yet — so the start is given
    // back. Without it, hold → release → re-take burns the cap and fails a member no gate ever judged.
    refundStart: true,
    paths: refusal.ledgers,
    failing: refusal.ledgers,
    // What the hold NAMES: the entries the range releases and the V it was measured against -- on the
    // record, so `holdText` renders the sentence from facts rather than from this caller's prose.
    quarantineRelease: { v: refusal.validated, entries: refusal.entries },
    by: 'quarantine_release_fence',
    rerun: refusal.reason,
    evidence: { batchId: (member.batch && member.batch.id) || null, failingFiles: refusal.ledgers.slice(), wake: refusal.reason },
  });
}

/**
 * Split a merge-first DRAW into the members admission may still consider and the ones it may not.
 *
 * Runs BEFORE anything is built or landed (the caller hands the result to the draw loop, whose only writer
 * is the CAS), for every draw -- batch or one-at-a-time, land-first or not.
 *
 * @returns {object[]} the members that were NOT refused, in the caller's own order. The refused ones are
 *          left out of the return value on purpose: they are already handled (held + recorded), and
 *          putting them on the caller's gate-first path would poison the train every innocent sibling
 *          would then ride -- which is the deadlock the order forbids.
 */
function refuseUnvalidated({ ctx, deps, workdir, config, members = [] } = {}) {
  const target = (config && config.target) || 'main';
  const progress = deps && typeof deps.progress === 'function' ? deps.progress : () => {};
  const keep = [];
  for (const member of members) {
    const refusal = refusalForMember({ cwd: workdir, target, tip: member.tip });
    if (refusal.unmeasured) {
      progress(`job ${member.id}: quarantine release fence not measured (no merge base with ${target} in this checkout) — not refused`);
      keep.push(member);
      continue;
    }
    if (!refusal.reason) {
      keep.push(member);
      continue;
    }
    // NEVER HOLD AN EMPTY RELEASE. A refusal that
    // names NO entry and NO ledger cannot be acted on by the submitter: there is nothing to prove, nothing
    // to re-run, and no sentence naming what the fence is waiting for -- and a hold on it is a one-way
    // door (a held job is never drawn). The guard's own arms always name their rows (export layouts,
    // receipts, fix-revert shas -- folded in by `gate.releaseFenceRefusal`), so reaching here means the
    // refusal outran its rows: the guard's reason text is reported, the member is KEPT -- never silently
    // dropped and never held on a sentence that names nothing.
    if (!refusal.entries.length && !refusal.ledgers.length) {
      progress(`job ${member.id}: quarantine release fence refused (${REASON}) but named no entry and no ledger — not held; ${String(refusal.reason).split('\n')[0]}`);
      keep.push(member);
      continue;
    }
    // The RE-CUT, before the hold. A QUEUE-OWNED release
    // (never a session's) whose refusal names a STRICT SUBSET of the rows it removes is not held:
    // the queue cancels it, memoizes the refused rows at V (`release-refusals.js`), and the next sweep
    // rebuilds the release WITHOUT them. Otherwise the job keeps today's HOLD, unchanged.
    const queue = require('./queue'); // lazy: queue.js owns the ONE holder and the ONE terminal writer
    const job = queue.readJob(ctx.root, member.id);
    if (job && queue.isQueueOwned(job)) {
      const recut = recutRowsFor(refusal, job);
      if (recut) {
        const at = queue.nowIso();
        releaseRefusals.recordRefusals(ctx.root, {
          v: refusal.validated, ledger: job.quarantineOf.ledger, rows: recut, jobId: member.id, nowIso: at,
        });
        // The queue's OWN terminal write (`finishJob`), the same patch `admission-stop.js#settleStopped`
        // and the queue-owned sweep write: `canceled`, the hold cleared, the reason on `canceledBy`.
        queue.finishJob(ctx.root, member.id, {
          state: 'canceled',
          reason: 'release_recut',
          canceledBy: { by: 'queue', reason: 'release_recut' },
          stopRequest: null,
          hold: null,
          timestamps: { ...(job.timestamps || {}), canceled: at },
        });
        queue.appendMetric(ctx.root, {
          contract: 2, event: 'release_recut', jobId: member.id, refused: recut.length, kept: job.quarantineOf.removed.length - recut.length, at,
        });
        progress(`job ${member.id}: queue-owned release re-cut (release_recut) — ${recut.length} refused row(s) memoized at V ${refusal.validated}; the release is rebuilt without them`);
        continue;
      }
    }
    // The typed refusal, on the admission metric row (the record `land stats` reads), BEFORE the hold:
    // the row is the verdict, the hold is the queue state, and neither is derived from the other.
    require('./admission-facts').recordAdmission(ctx.root, member, {
      status: 'refused',
      reason: REASON,
      facts: { base: refusal.base, train: member.tip },
      seconds: 0,
    });
    holdMember({ ctx, member, refusal });
    progress(`job ${member.id}: merge-first REFUSED before landing (${REASON}) — the release in ${refusal.ledgers.join(', ') || 'this range'} is not yet behind the fence; the other members of the draw are unaffected`);
  }
  return keep;
}

module.exports = {
  REASON,
  mergeBase,
  memberRange,
  refusalForMember,
  refuseUnvalidated,
  // The re-cut's two pure helpers, exported so a test can pin the subset rule without
  // driving a whole draw.
  refusalRows,
  recutRowsFor,
};
