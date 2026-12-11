'use strict';
// Two forwarded jobs were conflict-held, then `parkExpiredConflicts` ->
// `queue-holds.js#parkConflictHold` moved them to `state: 'parked_conflict'` with
// `parked.why: 'conflict_expired'` and DELETED `job.hold` (the hold moved into `holdHistory[]`). Their
// work had already landed on main under later resubmissions by the same session, but nothing ever
// looked at the parked records again: `superseded-held.js` requires `Boolean(job.hold)`, so a parked
// job was neither retired as superseded (that sweep's filter is fixed beside this) nor re-driven when
// the target moved on. They sat parked for days.
//
// THE RULE THIS MODULE ADDS: a `parked_conflict` job that is NOT superseded (the supersession sweep
// runs first in the same pass — see `batch-reconcile.js#sweepBlockedContained`), carries no
// `resumedBy`, is the NEWEST job of its branch (a newer job of the same branch — a later `land submit`
// — already supersedes it, so it is skipped `resubmitted`, never re-driven and never surfaced as
// exhausted), and whose target has MOVED PAST `parked.base`, is re-queued as a NEW job for the same
// branch/tip through the queue's OWN writers (`queue.enqueue` + `queue.resumeParkedBranch`, so the
// successor carries `resumes: <parked id>` and the parked record gains `resumedBy: <new id>` — exactly
// the link a `land submit` of the branch writes). The successor then rides the ordinary conflict hold
// -> resolver -> park cycle.
//
// BOUNDED per lineage: at most `LAND_PARKED_REDRIVE_MAX` re-drives (default 3; `0` turns the re-drive
// OFF) and no more than one per `LAND_PARKED_REDRIVE_MS` (default 6 h). The count lives on the parked
// record (`parked.redrive = { attempts, lastAt }`) and is carried forward onto the successor as a
// top-level `redrive` field so a successor that parks again continues the SAME count rather than
// restarting it. When the bound is reached the job is SURFACED, never silent: a
// `parked_redrive_exhausted` metric row (written ONCE — guarded by `parked.redrive.exhaustedAt`) and a
// `land status` line (`queue-holds.js#parkedLines`).
//
// EVIDENCE-ONLY, like `superseded-held.js`: an unreadable tip, an unreadable `parked.base` or a git
// probe that cannot answer is NEVER a reason to re-drive — the job is reported in `skipped` and left
// exactly where it is. Nothing here gates, builds a train, touches the window or writes a verdict.

const gitLib = require('./git');
const queue = require('./queue');
// One `detectedBy`/skip vocabulary, not a second copy: the kinds whose work is NOT a comparable branch
// of commits are the same list the supersession sweep skips.
const { SKIP_KINDS } = require('./superseded-held');

// The parked state, spelled as `queue-holds.js#PARKED_STATE` spells it (this module must never require
// queue-holds.js: that module is loaded by every queue boot and requires nothing back, so the edge is
// kept acyclic — see that file's "NO CYCLE, BY CONSTRUCTION" header).
const PARKED_STATE = 'parked_conflict';

// The two metrics events and the `by`/actor every re-drive records.
const METRIC_EVENT = 'parked_redrive';
const EXHAUSTED_EVENT = 'parked_redrive_exhausted';
const DEFAULT_ACTOR = 'parked-redrive-sweep';

// The bounds. Read PER CALL, the same `LAND_*` style `conflict-resolve.js#readKnob` and
// `conflict-escalate.js#conflictParkMs` established for this family — no `CTM_*`/`MEMDA_*` prefix, so
// `tools/flag-lint.js` does not own them (it reads raw CTM/MEMDA flags only).
const DEFAULT_REDRIVE_MAX = 3;
const DEFAULT_REDRIVE_MS = 6 * 60 * 60 * 1000;

// The job-record contract version (state.js#CONTRACT).
const CONTRACT = 1;

// The three git readers this module needs, defaulted to the directory's own leaf module. A caller may
// inject its own (`sweepParkedRedrive({ git })`) exactly as `superseded-held.js` allows.
const DEFAULT_GIT = Object.freeze({
  isAncestor: gitLib.isAncestor,
  revParseOrNull: gitLib.revParseOrNull,
});

// Why a parked job was NOT re-driven this pass. Every one is "read it and left it alone" — none is a
// settlement or a state change. (A record a submit already picked up — `resumedBy` — never reaches
// this list: it is filtered out of the candidates before the loop.)
const SKIP_REASON = Object.freeze({
  OFF: 'redrive-off',               // LAND_PARKED_REDRIVE_MAX=0
  EXHAUSTED: 'redrive-exhausted',   // attempts >= max; surfaced
  SPACING: 'redrive-spacing',       // last re-drive inside LAND_PARKED_REDRIVE_MS
  RESUBMITTED: 'resubmitted',       // a newer job of this branch already exists — do NOT re-drive
  NOT_MOVED: 'target-not-moved',    // parked.base unreadable, or the target has not moved past it
  UNREADABLE: 'unreadable-tip',     // the work's commit cannot be resolved in this repository
  LINK_MISMATCH: 'link-mismatch',   // the queue's link writer matched a DIFFERENT parked record
});

/** A finite non-negative integer wins; anything else (blank, unparseable, negative) falls back. */
function readKnob(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) return fallback;
  return value;
}

/** How many re-drives a parked lineage may have (default 3; `0` turns the re-drive OFF). */
function parkedRedriveMax() {
  return readKnob(process.env.LAND_PARKED_REDRIVE_MAX, DEFAULT_REDRIVE_MAX);
}

/** The minimum spacing between two re-drives of the same lineage (default 6 h). */
function parkedRedriveMs() {
  return readKnob(process.env.LAND_PARKED_REDRIVE_MS, DEFAULT_REDRIVE_MS);
}

function normalizeGit(injected) {
  if (!injected || typeof injected !== 'object') return DEFAULT_GIT;
  return {
    isAncestor: typeof injected.isAncestor === 'function' ? injected.isAncestor : DEFAULT_GIT.isAncestor,
    revParseOrNull: typeof injected.revParseOrNull === 'function' ? injected.revParseOrNull : DEFAULT_GIT.revParseOrNull,
  };
}

// Resolve a revision to a commit oid, or null. The `^{commit}` peel is load-bearing: `git rev-parse
// --verify --quiet <40-hex>` happily echoes a PHANTOM 40-hex oid with status 0 (it never checks the
// object exists), so a bare resolve would re-drive a job whose commit is not in the repository at all.
// Peeled to a commit, a missing object is a non-zero exit — "no answer", never evidence.
function resolveRev(api, cwd, rev) {
  if (typeof rev !== 'string' || !rev) return null;
  try {
    const value = api.revParseOrNull(cwd, `${rev}^{commit}`);
    return typeof value === 'string' && value ? value : null;
  } catch (error) {
    /* expected: an unreadable revision is not a commit — the caller records `unreadable-tip`/`not-moved`
       and moves on; it is never a reason to re-drive */
    void error;
    return null;
  }
}

// `true` / `false` / `null` (null = the probe could not answer). Only `true` is ever used as evidence.
function isAncestorOf(api, cwd, ancestor, descendant) {
  try {
    const answer = api.isAncestor(cwd, ancestor, descendant);
    return typeof answer === 'boolean' ? answer : null;
  } catch (error) {
    /* expected: a probe that cannot answer proves nothing — an inconclusive ancestry is not "the target
       moved", so the job is left exactly where it is */
    void error;
    return null;
  }
}

// The lineage counter on a record: the parked record's own `parked.redrive` first, then the top-level
// `redrive` a re-drive carries onto its successor (which survives a later park — `parkConflictHold`
// spreads the whole job). A record with neither is the head of a lineage: 0 attempts.
function redriveState(job) {
  const own = job && job.parked && job.parked.redrive && typeof job.parked.redrive === 'object' ? job.parked.redrive : null;
  const carried = job && job.redrive && typeof job.redrive === 'object' ? job.redrive : null;
  const source = own || carried || {};
  const attempts = Number.isInteger(source.attempts) && source.attempts >= 0 ? source.attempts : 0;
  return {
    attempts,
    lastAt: typeof source.lastAt === 'string' && source.lastAt ? source.lastAt : null,
    exhaustedAt: typeof source.exhaustedAt === 'string' && source.exhaustedAt ? source.exhaustedAt : null,
  };
}

// The `parked_conflict` records this module considers at all: parked, not already picked up by a
// submit (`resumedBy`), and not a kind whose work is not a comparable branch of commits.
function parkedCandidates(jobs) {
  return jobs.filter((job) => job && typeof job === 'object'
    && job.state === PARKED_STATE
    && !job.resumedBy
    && !SKIP_KINDS.includes(job.kind));
}

// The newest job of a branch, exactly as `queue-holds.js#resumeParkedBranch` finds it: over EVERY job
// with the same `branch` (any state), greatest id by `String(id).localeCompare`. Re-driving a parked
// job any older than that would duplicate a resubmission that already exists, and would also let the
// link writer match a DIFFERENT record. Returns the id (string) of the newest same-branch job, or null.
function newestBranchJobId(jobs, branch) {
  let newestId = null;
  for (const other of jobs) {
    if (!other || typeof other !== 'object' || other.branch !== branch) continue;
    if (newestId === null || String(other.id).localeCompare(String(newestId)) > 0) newestId = other.id;
  }
  return newestId;
}

function parkedAgeMs(job, now) {
  const at = job && job.parked && typeof job.parked.at === 'string' ? Date.parse(job.parked.at) : NaN;
  return Number.isFinite(at) ? Math.max(0, now - at) : null;
}

// One `land status` age spelling, reused from the status reader's own formatter (queue-holds.js) via
// `queue.formatAge` — the same number a reader already sees on the parked line.
function formatAge(ms) {
  return typeof queue.formatAge === 'function' ? queue.formatAge(ms) : '?';
}

// The ISO stamp a write carries, taken from the SWEEP's clock (`now`) rather than the wall clock, so a
// caller that injects `now` (every test) sees `lastAt`/`exhaustedAt`/`timestamps.queued` line up with
// the pass it ran.
function isoAt(ms) {
  return new Date(ms).toISOString();
}

// The successor record a re-drive writes. It is an ordinary queued job (the queue's own `enqueue`
// accepts it) plus two lineage facts: the top-level `redrive` counter carried forward, and the
// `forwarded`/`importRef` provenance of the parked job when it had one. `resumes`/`resumedBy` are NOT
// set here — `queue.resumeParkedBranch` is the queue's one link writer and is called after the enqueue.
function buildRedriveRecord({ job, tip, attempts, lastAt, cwd, queuedIso }) {
  return {
    contract: CONTRACT,
    id: queue.newJobId(),
    repo: job.repo,
    branch: job.branch,
    tip,
    title: job.title || job.branch,
    titleExplicit: Boolean(job.titleExplicit),
    // The same session the parked job was submitted by (the work is the same author's), so a later
    // supersession pass reads the chain as one submitter's.
    submittedBy: { ...(job.submittedBy && typeof job.submittedBy === 'object' ? job.submittedBy : {}), cwd, via: DEFAULT_ACTOR },
    state: 'queued',
    reason: null,
    priority: job.priority || 'normal',
    priorityHistory: [],
    preemptions: 0,
    base: null,
    train: null,
    tree: null,
    verdict: null,
    conflictPaths: [],
    conflictPreview: null,
    overlapWithTarget: [],
    policySource: job.policySource === undefined ? null : job.policySource,
    runnerPid: null,
    timestamps: { queued: queuedIso },
    gateLog: null,
    // The lineage counter, so a successor that parks again continues THIS chain's count.
    redrive: { attempts, lastAt, of: job.id },
    ...(job.forwarded && typeof job.forwarded === 'object' ? { forwarded: job.forwarded } : {}),
    ...(typeof job.importRef === 'string' && job.importRef ? { importRef: job.importRef } : {}),
  };
}

// sweepParkedRedrive({ root, cwd, target, targetTip, listJobs, readJob, writeJob, enqueueJob,
//                      linkResume, newJobId, appendMetric, git, now, limit })
//   root       the landing directory (`<root>/jobs`, `<root>/metrics`)
//   cwd        the repository both the parked tips and `targetTip` live in
//   target     the target branch name, for the report lines only
//   targetTip  the target's resolved commit, or null/'' when it did not resolve
//   ...        the queue writers / readers, injected so every branch is testable without a repository
//   now        the clock, in ms (defaults to Date.now())
//   limit      the bound on the parked candidates scanned (default 200)
// -> { redriven, surfaced, skipped, scanned }:
//   redriven  `[{ id, newJobId, attempts, linked }]` — the parked jobs re-queued as new jobs
//   surfaced  `[{ id, branch, attempts, ageMs, exhausted }]` — the jobs at/over the bound (every pass,
//             so a caller can print them; the metric row is written ONCE)
//   skipped   `[{ id, reason, ... }]` — every parked candidate left alone, with the reason it stopped
//             (`resubmitted` when a newer job of the branch already exists — never surfaced as
//             exhausted; `link-mismatch` when the queue's link writer named a different record)
function sweepParkedRedrive({
  root, cwd, target, targetTip, listJobs, readJob, writeJob, enqueueJob, linkResume, newJobId, appendMetric,
  git, now = Date.now(), limit = 200,
} = {}) {
  const api = normalizeGit(git);
  const list = typeof listJobs === 'function' ? listJobs : queue.listJobs;
  const read = typeof readJob === 'function' ? readJob : queue.readJob;
  const write = typeof writeJob === 'function' ? writeJob : queue.writeJob;
  const enqueue = typeof enqueueJob === 'function' ? enqueueJob : queue.enqueue;
  const linkParked = typeof linkResume === 'function' ? linkResume : queue.resumeParkedBranch;
  const nextId = typeof newJobId === 'function' ? newJobId : queue.newJobId;
  const metric = typeof appendMetric === 'function' ? appendMetric : queue.appendMetric;
  const redriven = [];
  const surfaced = [];
  const skipped = [];
  const workdir = typeof cwd === 'string' && cwd ? cwd : null;
  const targetOid = typeof targetTip === 'string' && targetTip ? targetTip : null;
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  // No repository or no resolved target is "nothing can be proven" — the caller's reconcile pass reads
  // this as an empty result, exactly as the sibling sweeps do.
  if (!workdir || !targetOid) return { redriven, surfaced, skipped, scanned: 0 };

  const max = parkedRedriveMax();
  const spacing = parkedRedriveMs();
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : 200;
  const all = list(root) || [];
  const candidates = parkedCandidates(all).slice(0, cap);
  let scanned = 0;

  for (const job of candidates) {
    scanned += 1;
    const id = job.id;
    const prior = redriveState(job);
    const ageMs = parkedAgeMs(job, at);

    // 1. RESUBMITTED: a newer job of this branch already exists (a `land submit` of the branch after the
    //    park created it — landed, queued, canceled, anything). Re-driving would duplicate work that is
    //    already done or already in flight, and the link writer would match THAT newer record instead of
    //    this one. Same newest-of-branch rule as `resumeParkedBranch`, so it also guarantees the link
    //    matches THIS record. A resubmitted job is skipped, never surfaced as exhausted.
    const newestId = newestBranchJobId(all, job.branch);
    if (newestId !== null && String(newestId) !== String(id)) {
      skipped.push({ id, reason: SKIP_REASON.RESUBMITTED });
      continue;
    }

    // 2. The bound. `0` is OFF (today's behaviour by an operator's choice, like LAND_CONFLICT_PARK_MS).
    if (max === 0 || prior.attempts >= max) {
      if (max > 0 && !prior.exhaustedAt) {
        // SURFACE: one metric row per lineage, guarded write-once by `exhaustedAt` so a per-pass sweep
        // never spams the metrics stream.
        const exhaustedAt = isoAt(at);
        write(root, { ...job, parked: { ...(job.parked || {}), redrive: { attempts: prior.attempts, lastAt: prior.lastAt, exhaustedAt } } });
        metric(root, {
          event: EXHAUSTED_EVENT, jobId: id, branch: job.branch, attempts: prior.attempts, max, ageMs, parkedAt: job.parked && job.parked.at ? job.parked.at : null,
        });
      }
      surfaced.push({ id, branch: job.branch || '', attempts: prior.attempts, ageMs, max, exhausted: max > 0 });
      skipped.push({ id, reason: max === 0 ? SKIP_REASON.OFF : SKIP_REASON.EXHAUSTED });
      continue;
    }

    // 3. Spacing: never more than one re-drive per `LAND_PARKED_REDRIVE_MS`, counted on the record.
    if (prior.lastAt) {
      const lastMs = Date.parse(prior.lastAt);
      if (Number.isFinite(lastMs) && at - lastMs < spacing) {
        skipped.push({ id, reason: SKIP_REASON.SPACING });
        continue;
      }
    }

    // 4. The target must have MOVED PAST `parked.base` — re-driving against the very base the job
    //    conflicted on would only re-conflict. An unreadable base, or a base the target has not moved
    //    past, is NOT evidence of a fresh attempt: leave the job exactly where it is.
    const base = resolveRev(api, workdir, job.parked && job.parked.base);
    if (!base || base === targetOid || isAncestorOf(api, workdir, base, targetOid) !== true) {
      skipped.push({ id, reason: SKIP_REASON.NOT_MOVED });
      continue;
    }

    // 5. The work's commit must be resolvable — a forwarded job's object may live on its `importRef`
    //    rather than the bare tip. An unreadable commit is reported (`unreadable-tip`), never re-driven.
    const tip = resolveRev(api, workdir, job.tip) || resolveRev(api, workdir, job.importRef);
    if (!tip) {
      skipped.push({ id, reason: SKIP_REASON.UNREADABLE });
      continue;
    }

    // Re-drive: a NEW job through the queue's own writers, then the queue's own link writer. The
    // parked record's counter is written FIRST (so `resumeParkedBranch`'s `{...newest, resumedBy}`
    // preserves it), then the link sets `resumes`/`resumedBy` on both records.
    const attempts = prior.attempts + 1;
    const lastAt = isoAt(at);
    const record = buildRedriveRecord({ job, tip, attempts, lastAt, cwd: workdir, queuedIso: lastAt, newJobId: nextId });
    enqueue(root, record);
    write(root, { ...job, parked: { ...(job.parked || {}), redrive: { attempts, lastAt } } });
    const linked = linkParked(root, { branch: job.branch, jobId: record.id });
    // `linked` is the parked id `resumeParkedBranch` matched. The resubmitted guard above means the
    // newest other job of the branch IS this record, so the link must name it; anything else is a
    // failure — the successor is already queued (leave it), but this re-drive is not a success.
    metric(root, {
      event: METRIC_EVENT, jobId: id, newJobId: record.id, branch: job.branch, attempts, max, ageMs, linked: linked || null,
    });
    if (linked !== id) {
      skipped.push({ id, reason: SKIP_REASON.LINK_MISMATCH, newJobId: record.id, linked: linked || null });
      continue;
    }
    redriven.push({ id, newJobId: record.id, attempts, linked: linked || null });
  }

  return { redriven, surfaced, skipped, scanned };
}

module.exports = {
  PARKED_STATE,
  METRIC_EVENT,
  EXHAUSTED_EVENT,
  DEFAULT_ACTOR,
  DEFAULT_REDRIVE_MAX,
  DEFAULT_REDRIVE_MS,
  SKIP_REASON,
  parkedRedriveMax,
  parkedRedriveMs,
  parkedCandidates,
  redriveState,
  sweepParkedRedrive,
};
