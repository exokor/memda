'use strict';
// The runner's settlement of drawn jobs whose tip the target ALREADY contains.
//
// Why this exists: an owner-directed direct merge moves the target onto a branch the
// queue still holds a job for, and that job's batch — gating when the ref moved — hits
// `cas_lost` and is requeued onto the new main by existing code. The next drain then draws
// jobs whose work is already IN the target: `inspectInclusion` can PROVE it, but the reader is
// read-only, so the runner would gate a train to learn what ancestry already answers and the job
// would keep its place in the queue for nothing. So the runner asks ONCE, before the train is built
// and before any gate, and finishes the contained ones `landed` (the in-progress case).
//
// The inclusion question is `execution-progress.inspectInclusion` — the reader that already
// answers "is this tip contained, and on what evidence", and that never claims `included: true` off a
// probe which threw or answered anything but a boolean (`git merge-base --is-ancestor` exits 0/1/other,
// so "not a boolean" is a real outcome). This module owns no ancestry of its own: it takes the reader
// and the two terminal writes as injected dependencies, so every branch is testable without a
// repository.
//
// What it does NOT do: it never gates, never builds a train, never touches the window or the batch
// records, and never settles a job whose evidence could not be read — a throwing reader, or a target
// tip that never resolved, leaves that job in `remaining` and the caller gates it exactly as before.

const git = require('./git');
const queue = require('./queue');
const progress = require('./execution-progress');
const provenance = require('./provenance');

// The `landedBy` a contained job lands with. `kind` names the CAUSE (the target moved
// under the job), `proof` names the EVIDENCE (`inspectInclusion`'s own `ancestor-proven` reason).
const LANDED_BY = Object.freeze({ kind: 'already_in_target', proof: 'ancestor-proven' });
// The metrics row a settlement appends — an EVENT row, like `batch`/`refused`/`retipped`, so a
// reader that counts state transitions skips it (it carries no `to`) and the ETA never samples it.
const SETTLED_EVENT = 'settled_already_in_target';

// A PUBLISH job (`kind: 'sync'`, the marker `sortOrder`/`hold`/`retargetSyncMembers` all read) is
// NEVER settled here, however its tip reads. Its work is the PUSH — `sync-cli.finishSyncJob`, reached
// through the runner's own `afterTrainLanded` — not the commit content: a sync job's `tip` is the
// commit it wants origin to have, so it becomes an ancestor of the target the moment the target moves
// onto it, which is the ordinary case rather than the exception. Settling it `landed` here would
// report a publish nobody performed (and skip `retargetSyncMembers`, which owns its tip), so it stays
// in `remaining` and the runner takes it the ordinary way.
const PUBLISH_KIND = 'sync';

// The default reader: `inspectInclusion` over a `git merge-base --is-ancestor` probe in `cwd` (the
// submitting worktree — the repository the drawn job and the target tip both live in). Injected in
// tests; the module never re-implements the ancestry itself.
function inspectWith(cwd) {
  return (jobs, targetOid) => progress.inspectInclusion(jobs, targetOid, (tip, oid) => git.isAncestor(cwd, tip, oid));
}

// One job's inclusion rows, or `null` when the reader could not be read at all. Unreadable evidence
// is REPORTED (never a silent catch) and is never a reason to settle: the caller gates the job.
function rowsFor(read, job, targetOid, target) {
  try {
    const rows = read([job], targetOid);
    if (Array.isArray(rows)) return rows;
    console.error(`[landing] contained-settle: inclusion reader returned no rows for job ${job && job.id} against ${target || targetOid}`);
    return null;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    console.error(`[landing] contained-settle: inclusion reader threw for job ${job && job.id} against ${target || targetOid}: ${message}`);
    return null;
  }
}

// The destination pointer this settle writes. The evidence is
// exactly the one that settled the job — `inspectInclusion`'s `included: true`, whose reason is
// `ancestor-proven` — so nothing new is spawned: the row already read is what this record cites.
function landedAsFor(job) {
  return {
    jobId: job && job.id !== undefined ? job.id : null,
    branch: job && typeof job.branch === 'string' && job.branch ? job.branch : null,
    commit: job && typeof job.tip === 'string' && job.tip ? job.tip : null,
    detectedBy: provenance.DETECTED_BY.ANCESTOR,
    at: queue.nowIso(),
  };
}

// The terminal patch: `landed`, no reason, and the `landedBy` provenance. `verdict` is DELIBERATELY left
// untouched — being contained in the target is not a PASS, so this writes no verdict
// and a never-gated job's record keeps reading `null` there.
//
// `landedAs` rides in the SAME patch object, so the settle stays ONE `writeJob`: a reader never
// sees a landed job whose destination pointer is missing (or the reverse).
function landedPatch(job) {
  return {
    state: 'landed',
    reason: null,
    landedBy: { ...LANDED_BY },
    landedAs: landedAsFor(job),
    timestamps: { ...(job.timestamps || {}), landed: queue.nowIso() },
  };
}

// settleContainedJobs({ root, cwd, target, targetTip, jobs, inspect, finishJob, appendMetric })
//   root        the landing directory (`<root>/jobs`, `<root>/metrics`)
//   cwd         the repository both the job tips and `targetTip` live in (the probe's workdir)
//   target      the target branch name, for the one report line (never a decision input)
//   targetTip   the target's resolved commit, or null/'' when it did not resolve
//   jobs        the drawn job records, in train order
//   inspect     `(jobs, targetOid) -> rows` (default: `inspectInclusion` with a real git probe)
//   finishJob   `(root, id, patch, metric)` (default: `queue.finishJob`)
//   appendMetric`(root, entry) -> file` (default: `queue.appendMetric`)
// -> { remaining, settled }: `remaining` is the drawn jobs NOT proven contained, in their original
// order (the caller builds the train from exactly these); `settled` is the finished records.
function settleContainedJobs({ root, cwd, target, targetTip, jobs, inspect, finishJob, appendMetric }) {
  const list = Array.isArray(jobs) ? jobs : [];
  const read = typeof inspect === 'function' ? inspect : inspectWith(cwd);
  const finish = typeof finishJob === 'function' ? finishJob : queue.finishJob;
  const metric = typeof appendMetric === 'function' ? appendMetric : queue.appendMetric;
  const remaining = [];
  const settled = [];
  for (const job of list) {
    // A publish job is never settled on ancestry (see PUBLISH_KIND): its tip being contained says
    // nothing about whether origin was pushed, and the push is the whole job.
    if (job && job.kind === PUBLISH_KIND) {
      remaining.push(job);
      continue;
    }
    const row = (rowsFor(read, job, targetTip, target) || [])[0] || null;
    // Only `included: true` settles. `false` (not an ancestor), `null` (no tip / no target / probe
    // error / probe unavailable) and no row at all are all "not proven contained" — the job stays.
    if (!row || row.included !== true) {
      remaining.push(job);
      continue;
    }
    settled.push(finish(root, job.id, landedPatch(job), {}));
    metric(root, { event: SETTLED_EVENT, jobId: job.id });
  }
  return { remaining, settled };
}

// The SECOND ARM: the reconciling sweep for
// the terminal-but-UNFINISHED jobs.
//
// A `blocked`/`parked_conflict` job is terminal for the RUNNER (it is never re-picked, and the
// terminal write drops it from `queue.json`'s `order` — `parts/02-main-red.js#finishJobLocked`), but
// that says nothing about whether its WORK is in the target. The sweep asks ONCE per job —
// `inspectInclusion` over the caller's own `isAncestor` probe — and does exactly ONE of two things,
// never neither and never a third:
//
//   ARM 1 — `included: true`: the tip is PROVEN contained. The job is finished
//   `landed` with `landedBy = { kind: 'already_in_target', priorState: <its own terminal state> }`.
//
//   ARM 2 — `included: false`: the probe PROVED the tip is unlanded. When the caller supplies
//   a `branchTip` probe AND a `recoverJob` writer AND the branch ref still exists, the job goes back
//   into `order` as `queued` with a RECORDED reason, so a runner picks it up. Anything else (no
//   branch, no probe, an unreadable/inconclusive row, or a job the writer refuses because it is already
//   at the rescue bound) is REPORTED, not repaired: the job is left exactly where it is and the
//   accounting pass (`lib/landing/accounting.js`) lists it in `unaccounted[]` with its reason and age.
//   The recorded-transition rule of commit <sha> is what arm 2 preserves: a terminal state is
//   left only through a recorded reason (`recoveredBy`).
//
// This is the SAME proof and the SAME non-verdict rule as `settleContainedJobs` above (being
// contained in the target is not a PASS, and `verdict` is deliberately not written). What differs is
// where the candidates come from — `listJobs()` scanned for a terminal-but-unfinished state, not the
// drawn train members — and that the scan is BOUNDED (`limit`, default 200) so a store with thousands
// of records cannot make one call do unbounded git work. Every call is idempotent: a job settled or
// recovered by one call is `landed`/`queued` for the next and is never scanned again.
//
// A publish job (`kind: 'sync'`) is never settled here, for the same reason `settleContainedJobs`
// skips it: its work is the PUSH, and its tip being an ancestor of the target says nothing about
// whether origin received it.
//
// The caller may inject the inclusion reader (`inspect`), the two terminal writes (`finishJob`,
// `appendMetric`) and two extra dependencies (`branchTip`, `recoverJob`) exactly as
// `settleContainedJobs` allows, so every branch is testable without a repository. With no reader and
// no `isAncestor` probe and no `cwd`, nothing is proven and nothing settles — an unsettled job is
// always the safe answer; with no `branchTip`/`recoverJob` the second arm reports and never repairs.

// The RECOVERABLE states — the terminal states whose work is NOT finished
// (`blocked`, `parked_conflict`). Derived from the canonical set so nothing is re-spelled: a terminal
// job is a final answer unless it is one of the two unfinished terminals (`landed`, `failed` and
// `canceled` ARE final answers). No state is added, renamed or removed.
const RECOVERABLE_STATES = Object.freeze(
  queue.TERMINAL_STATES.filter((state) => state !== 'landed' && state !== 'failed' && state !== 'canceled'),
);

// The recover-arm reason (a stable identifier a reader can match on) and the report-arm reasons
// (why this record was NOT repaired — the job stays put and the accounting pass lists it).
const RECOVERY_REASON = Object.freeze({ BRANCH_STILL_EXISTS: 'branch-still-exists' });
const REPORT_REASON = Object.freeze({
  BRANCH_GONE: 'branch-gone',
  RECOVERY_REFUSED: 'recovery-refused',
  NOT_PROVEN_UNLANDED: 'not-proven-unlanded',
  // (the rule: "count repeated rescues and escalate; never retry blindly"): the job has been
  // repaired up to the rescue bound and the writer REFUSED this pass. It is an escalation — the job
  // stays exactly where it is (never moved, so the recorded-transition rule is untouched) and the row
  // carries `count`, the number of rescues already performed, so a human sees the job was rescued N
  // times rather than a pass that silently requeued it every tick forever.
  RESCUE_BOUND_REACHED: 'rescue-bound-reached',
});

function unfinishedLandedPatch(job) {
  return {
    state: 'landed',
    reason: null,
    landedBy: {
      kind: 'already_in_target',
      proof: 'ancestor-proven',
      // The record's OWN terminal state, so a `parked_conflict` settlement is not mislabelled `blocked`.
      priorState: job && typeof job.state === 'string' ? job.state : 'blocked',
    },
    // The same destination pointer, in the same atomic record write as `landedBy`.
    landedAs: landedAsFor(job),
    timestamps: { ...(job.timestamps || {}), landed: queue.nowIso() },
  };
}

function settleContainedBlockedJobs({
  root, cwd, target, targetTip, isAncestor, inspect, finishJob, appendMetric,
  // Arm 2's two extra dependencies. Neither has a default: a caller that wants the repair (the
  // recovery pass, `lib/landing/recovery.js`) injects both; every existing caller omits them and keeps
  // the settle-only behaviour byte for byte.
  branchTip, recoverJob, limit = 200, listJobs,
} = {}) {
  const probe = typeof isAncestor === 'function'
    ? isAncestor
    : (cwd ? (tip, oid) => git.isAncestor(cwd, tip, oid) : null);
  const read = typeof inspect === 'function'
    ? inspect
    : (probe ? (jobs, targetOid) => progress.inspectInclusion(jobs, targetOid, probe) : null);
  const finish = typeof finishJob === 'function' ? finishJob : queue.finishJob;
  const metric = typeof appendMetric === 'function' ? appendMetric : queue.appendMetric;
  const list = typeof listJobs === 'function' ? listJobs : queue.listJobs;
  const headOf = typeof branchTip === 'function' ? branchTip : null;
  const recover = typeof recoverJob === 'function' ? recoverJob : null;
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : 200;
  const settled = [];
  const recovered = [];
  const flagged = [];
  let scanned = 0;
  if (!read) return { settled, recovered, flagged, scanned };
  for (const job of list(root)) {
    if (scanned >= cap) break;
    if (!job || !RECOVERABLE_STATES.includes(job.state) || job.kind === PUBLISH_KIND) continue;
    scanned += 1;
    const row = (rowsFor(read, job, targetTip, target) || [])[0] || null;
    // ARM 1: only `included: true` settles. Unreadable evidence (null), a non-ancestor (false) and a
    // missing row all fall through to arm 2 — never a fabricated landing.
    if (row && row.included === true) {
      settled.push(finish(root, job.id, unfinishedLandedPatch(job), {}));
      metric(root, { event: SETTLED_EVENT, jobId: job.id, priorState: job.state });
      continue;
    }
    // ARM 2 runs only when the caller asked for the repair (both dependencies supplied). Every
    // caller omits them and keeps its exact behaviour: an unproven/unlanded row is left alone
    // and unreported, never a fabricated landing and never a requeue.
    if (!recover || !headOf) continue;
    const branch = typeof job.branch === 'string' && job.branch ? job.branch : null;
    const unlanded = Boolean(row) && row.included === false;
    if (unlanded && branch) {
      // Repair ONLY on two proven facts: the probe said `not-an-ancestor` (an inconclusive probe proves
      // nothing and must never requeue) AND `refs/heads/<branch>` still resolves (the work is still
      // reachable, so a runner can re-gate it). A branch that is GONE cannot be re-gated — report it.
      const head = headOf(branch);
      if (typeof head === 'string' && head) {
        const result = recover(root, job.id, {
          reason: RECOVERY_REASON.BRANCH_STILL_EXISTS,
          priorState: job.state,
          branchTip: head,
        });
        if (result && result.ok) {
          recovered.push({ ...result.job, id: result.job && result.job.id ? result.job.id : job.id });
          continue;
        }
        // A refused repair carries its OWN reason: the rescue bound is an ESCALATION, not a
        // generic refusal, and its `count` rides the row so the report names how many rescues preceded
        // it. Every other refusal keeps the `recovery-refused` row, shape for shape.
        if (result && result.reason === REPORT_REASON.RESCUE_BOUND_REACHED) {
          flagged.push({ id: job.id, branch, state: job.state, reason: REPORT_REASON.RESCUE_BOUND_REACHED, count: result.count });
          continue;
        }
        flagged.push({ id: job.id, branch, state: job.state, reason: REPORT_REASON.RECOVERY_REFUSED });
        continue;
      }
      flagged.push({ id: job.id, branch, state: job.state, reason: REPORT_REASON.BRANCH_GONE });
      continue;
    }
    // Unlanded-but-branchless, or an inconclusive row (`included: null`) / no row: nothing was PROVEN,
    // so the job is left exactly where it was and reported as such.
    flagged.push({ id: job.id, branch: branch || '', state: job.state, reason: REPORT_REASON.NOT_PROVEN_UNLANDED });
  }
  return {
    settled: settled.map((job) => job.id),
    recovered: recovered.map((job) => job.id),
    flagged,
    scanned,
  };
}

module.exports = {
  LANDED_BY,
  SETTLED_EVENT,
  RECOVERABLE_STATES,
  RECOVERY_REASON,
  REPORT_REASON,
  settleContainedJobs,
  settleContainedBlockedJobs,
};
