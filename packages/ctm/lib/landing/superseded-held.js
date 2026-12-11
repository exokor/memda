'use strict';
// A job that is
// HELD (`job.hold`) in a non-terminal state can sit `queued` indefinitely even though EVERY commit it
// carried had already landed on the target under DIFFERENT job ids — the same session's resubmissions
// (`...-r2`) for the same work. Those resubmissions were rebased, so their patch ids and trees differ
// and neither `provenance.js#findLandedAs` (ancestry / patch-id / tree-equal) nor
// `contained-settle.js` (tip-is-an-ancestor) could fire: the held tip is NOT an ancestor of the
// target, and its patches are not equivalent to the landed ones.
//
// What DOES survive a rebase is the COMMIT SUBJECT. So this module asks two questions no existing
// detector asks, in this order, for a held job whose own commits could not be landed by ancestry:
//
//   ARM "titles"  — do the subjects of this held job's commits ALL appear among the subjects of the
//                   commits of jobs that (a) are the SAME submitter session, (b) landed AFTER this job
//                   was queued, and (c) whose landed commit (`train || tip`) is an ancestor of the
//                   target? If so the work is on the target under another id. This is the case the
//                   title arm exists to detect.
//
//   ARM "content" — failing a title match, does the target carry the SAME blob for every path this
//                   held job changed (`merge-base(tip, target)..tip`)? If so the content is already
//                   there even though no landed job's subjects line up.
//
// Both arms are EVIDENCE-ONLY: an unreadable tip, an unreadable range or a failing git child is never
// a reason to settle — the job stays `queued` and is reported in `skipped`. Nothing here gates,
// builds a train, touches the window or writes a verdict; the retirement itself goes through the
// queue's own writers (`sweepSupersededHeld` below).
//
// BOUNDED WORK: per held job the module runs a constant handful of git children plus one `log` walk
// per candidate job, and the caller (`sweepSupersededHeld`) bounds the scan to `limit` records. It
// runs on the runner's per-run advisory sweep, so the bound is a requirement, not an optimisation.

const gitLib = require('./git');
const queue = require('./queue');
const containedSettle = require('./contained-settle');
const provenance = require('./provenance');

// The three git readers this module needs, defaulted to the directory's own leaf module. A caller may
// inject its own (`findSupersededHeld({ git })`) exactly as `contained-settle.js` allows injecting its
// inclusion reader; with none injected the real `./git` helpers are used.
const DEFAULT_GIT = Object.freeze({
  runGitRaw: gitLib.runGitRaw,
  isAncestor: gitLib.isAncestor,
  revParseOrNull: gitLib.revParseOrNull,
});

// The `actor` every retirement this module performs is recorded with, and the metrics event name —
// both stable identifiers a reader can match on.
const DEFAULT_ACTOR = 'superseded-held-sweep';
const METRIC_EVENT = 'held_job_superseded';

// The two evidence spellings, taken from `provenance.js#DETECTED_BY` (the ONE `detectedBy`
// vocabulary) rather than re-spelled here.
const DETECTED_BY = Object.freeze({
  TITLE_MATCH: provenance.DETECTED_BY.TITLE_MATCH,
  CONTENT_CONTAINED: provenance.DETECTED_BY.CONTENT_CONTAINED,
});

// A job can be HELD-and-unfinished in three states: `queued` (a hold sits on a job that has not
// started — the case above) plus the two terminal-but-unfinished states `contained-settle.js` already
// owns. RECOVERABLE_STATES is REUSED, never re-spelled, so the two sweeps can never disagree about
// which records are "held and unfinished".
const HELD_STATES = Object.freeze(['queued', ...containedSettle.RECOVERABLE_STATES]);

// The state `queue-holds.js#parkConflictHold` writes when a
// conflict hold expires. It DELETES `job.hold` (moving it into `holdHistory[]`), so `Boolean(job.hold)`
// below silently excluded exactly the records this sweep exists for — a parked job was never retired as
// superseded, nor re-driven (`parked-redrive.js`). Both are now candidates.
const PARKED_STATE = 'parked_conflict';

// Kinds whose work is NOT a branch of commits to compare. A `sync` job publishes a tip, a `revert`
// carries its own inverse semantics, and a `quarantine` job edits a ledger: an identical SUBJECT
// (or identical blobs on the paths it touches) proves nothing about any of them, so none is ever a
// candidate here.
const SKIP_KINDS = Object.freeze(['sync', 'revert', 'quarantine']);

// The three skip reasons. `unreadable` is "the evidence could not be read" (never a settlement);
// `contained` is "the tip is an ancestor of the target, so this is contained-settle's case, not ours";
// `not-superseded` is "read fine, neither arm proved the work is on the target".
const SKIP_REASON = Object.freeze({ UNREADABLE: 'unreadable', CONTAINED: 'contained', NOT_SUPERSEDED: 'not-superseded' });

// The record separator between a commit hash and its subject in the one `log` walk (`%x1f` is the
// ASCII unit separator). `--format=%s` alone would make an EMPTY subject indistinguishable from the
// blank line that terminates the output; pairing it with `%H` keeps every line a real commit.
const LOG_FORMAT = '%H%x1f%s';
const FIELD_SEP = '\x1f';

// The injection seam: a caller may pass some, all, or none of the three readers.
function normalizeGit(injected) {
  if (!injected || typeof injected !== 'object') return DEFAULT_GIT;
  return {
    runGitRaw: typeof injected.runGitRaw === 'function' ? injected.runGitRaw : DEFAULT_GIT.runGitRaw,
    isAncestor: typeof injected.isAncestor === 'function' ? injected.isAncestor : DEFAULT_GIT.isAncestor,
    revParseOrNull: typeof injected.revParseOrNull === 'function' ? injected.revParseOrNull : DEFAULT_GIT.revParseOrNull,
  };
}

// `git`'s stdout, or null when the child exited non-zero or could not run. A null is "no answer" —
// never evidence (see the header's "unreadable is never a settlement" rule).
function readGit(api, cwd, args) {
  try {
    const res = api.runGitRaw(cwd, args);
    if (!res || res.status !== 0) return null;
    return typeof res.stdout === 'string' ? res.stdout : String(res.stdout || '');
  } catch (error) {
    /* expected: git could not answer for this probe (a missing object, a ref gone under us) — "no
       answer" is not evidence, so the caller reports the job and never settles it. */
    void error;
    return null;
  }
}

// Resolve a revision to a commit oid, or null. Covers `job.tip` being a non-string as well as a
// revision git cannot name.
function resolveRev(api, cwd, rev) {
  if (typeof rev !== 'string' || !rev) return null;
  try {
    const value = api.revParseOrNull(cwd, rev);
    return typeof value === 'string' && value ? value : null;
  } catch (error) {
    /* expected: an unreadable revision is not a commit — the caller records `unreadable` and moves on */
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
    /* expected: a probe that cannot answer proves nothing — an inconclusive ancestry is not a landing */
    void error;
    return null;
  }
}

function mergeBase(api, cwd, a, b) {
  const stdout = readGit(api, cwd, ['merge-base', a, b]);
  if (!stdout) return null;
  const first = stdout.split('\n').map((line) => line.trim()).filter(Boolean)[0];
  return first || null;
}

// The non-merge commits in `<from>..<to>` as `[{ hash, subject }]`, or null when git cannot read the
// range. Equivalent to `rev-list --no-merges <from>..<to>` with the subjects attached.
function commitsBetween(api, cwd, from, to) {
  const stdout = readGit(api, cwd, ['log', '--no-merges', `--format=${LOG_FORMAT}`, `${from}..${to}`]);
  if (stdout === null) return null;
  return stdout.split('\n').filter((line) => line.length > 0).map((line) => {
    const at = line.indexOf(FIELD_SEP);
    if (at < 0) return { hash: line, subject: '' };
    return { hash: line.slice(0, at), subject: line.slice(at + 1) };
  });
}

// The submitter session of a job: `submittedBy.session`, else `forwarded.session`, else null. A
// forward carries the ORIGINAL session in `forwarded.session` (the forwarded shape), which is what
// makes the held job and its resubmissions the same submitter.
function sessionOf(job) {
  if (!job || typeof job !== 'object') return null;
  const submitted = job.submittedBy && job.submittedBy.session;
  if (typeof submitted === 'string' && submitted) return submitted;
  const forwarded = job.forwarded && job.forwarded.session;
  if (typeof forwarded === 'string' && forwarded) return forwarded;
  return null;
}

function timeMs(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

// The records this module considers at all: held-and-unfinished, and not a kind whose work is not
// comparable commits. Two shapes carry a hold: a `queued` record with `job.hold`, and a
// `parked_conflict` record whose `hold` was moved into `holdHistory[]` by `parkConflictHold` (the
// parked-conflict state above) — the second has NO `job.hold`, so it is admitted by STATE. A `blocked`
// record is admitted the old way, by its hold.
function heldCandidates(jobs) {
  return jobs.filter((job) => job && typeof job === 'object'
    && HELD_STATES.includes(job.state)
    && (Boolean(job.hold) || job.state === PARKED_STATE)
    && !SKIP_KINDS.includes(job.kind));
}

// The hold facts a parked record no longer carries on `job.hold`: the LAST `holdHistory[]` row
// (the one `parkConflictHold` appended released `how: 'parked'`). Used for the metrics row's
// `holdReason`, so a parked retirement reports the same reason a held one would.
function holdReasonOf(job) {
  if (job && job.hold && typeof job.hold.reason === 'string') return job.hold.reason;
  const history = job && Array.isArray(job.holdHistory) ? job.holdHistory : [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const row = history[i];
    if (row && typeof row.reason === 'string') return row.reason;
  }
  return null;
}

// ARM "titles". Returns the id of the latest-landed contributing candidate when EVERY held subject is
// covered, else null. Any candidate the module cannot read is simply skipped (never a reason to
// settle, never a reason to abort the arm).
function titleArm({ api, cwd, target, job, titles, jobs }) {
  const session = sessionOf(job);
  if (!session) return null;
  const queuedMs = timeMs(job.timestamps && job.timestamps.queued);
  if (queuedMs === null) return null;
  const wanted = new Set(titles);
  const covered = new Set();
  let latest = null;
  for (const other of jobs) {
    if (!other || other === job || other.id === job.id) continue;
    if (other.state !== 'landed') continue;
    if (sessionOf(other) !== session) continue;
    const landedMs = timeMs(other.timestamps && other.timestamps.landed);
    // "landed after the held job was queued" — a candidate that landed first cannot supersede this job.
    if (landedMs === null || !(landedMs > queuedMs)) continue;
    const landedCommit = other.train || other.tip;
    if (typeof landedCommit !== 'string' || !landedCommit) continue;
    // Cheap ancestry gate FIRST: the landed commit must already be on the target.
    if (isAncestorOf(api, cwd, landedCommit, target) !== true) continue;
    const subjects = candidateSubjects({ api, cwd, target, other });
    if (!subjects) continue;
    let contributed = false;
    for (const subject of subjects) {
      if (!wanted.has(subject)) continue;
      covered.add(subject);
      contributed = true;
    }
    if (!contributed) continue;
    if (!latest || landedMs > latest.ms) latest = { id: other.id, ms: landedMs };
  }
  if (!latest) return null;
  // "If EVERY subject of the held job appears among them" — a partial cover is NOT a supersede.
  for (const title of titles) if (!covered.has(title)) return null;
  return latest.id;
}

// One candidate's commit subjects: `<base>..<tip>` when the candidate records a `base`, else the
// commits between the candidate's tip and the target (`merge-base(tip, target)..tip`). A failure to
// read any part of it returns null so the arm skips that candidate rather than guessing.
function candidateSubjects({ api, cwd, target, other }) {
  const tip = resolveRev(api, cwd, other.tip);
  if (!tip) return null;
  const from = typeof other.base === 'string' && other.base
    ? resolveRev(api, cwd, other.base)
    : mergeBase(api, cwd, tip, target);
  if (!from) return null;
  const commits = commitsBetween(api, cwd, from, tip);
  if (!commits) return null;
  return commits.map((commit) => commit.subject);
}

// ARM "content". True when the held tip and the target carry the SAME blob for every path the held
// job changed. An unreadable diff, or a job that changed nothing, is NOT evidence of containment.
function contentArm({ api, cwd, target, tip, base }) {
  const stdout = readGit(api, cwd, ['diff', '--name-only', base, tip]);
  if (stdout === null) return false;
  const paths = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  if (!paths.length) return false;
  try {
    const res = api.runGitRaw(cwd, ['diff', '--quiet', tip, target, '--', ...paths]);
    return Boolean(res) && res.status === 0;
  } catch (error) {
    /* expected: a diff that cannot run proves nothing — the job is left exactly where it is */
    void error;
    return false;
  }
}

// findSupersededHeld({ cwd, targetTip, jobs, git }) — pure apart from the injected git readers.
// Returns `{ superseded, skipped }`:
//   superseded  `[{ id, supersededBy, detectedBy, titles }]` — the held jobs whose work the target
//               already carries (`supersededBy` the landed job for `title-match`, null for
//               `content-contained`).
//   skipped     `[{ id, reason }]` — every held job this call could NOT prove superseded, with the
//               reason it stopped (`unreadable` / `contained`).
function findSupersededHeld({ cwd, targetTip, jobs, git, limit = Infinity } = {}) {
  const api = normalizeGit(git);
  const superseded = [];
  const skipped = [];
  const list = Array.isArray(jobs) ? jobs.filter((job) => job && typeof job === 'object') : [];
  const workdir = typeof cwd === 'string' && cwd ? cwd : null;
  const target = typeof targetTip === 'string' && targetTip ? targetTip : null;
  // No repository or no resolved target tip is "nothing can be proven" — every job stays put and the
  // caller's reconcile pass reads this as an empty result, exactly as contained-settle does.
  if (!workdir || !target) return { superseded, skipped };

  // The cap bounds the HELD candidates scanned, never the job list itself: the list holds every job ever
  // submitted (thousands, oldest first) and the title arm needs the landed superseders in it.
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : Infinity;
  for (const job of heldCandidates(list).slice(0, cap)) {
    const id = job.id;
    // 1. Resolve the tip. An unreadable tip is reported and NEVER settled.
    const tip = resolveRev(api, workdir, job.tip);
    if (!tip) {
      skipped.push({ id, reason: SKIP_REASON.UNREADABLE });
      continue;
    }
    // 2. The held job's own commits, `merge-base(tip, target)..tip`.
    const base = mergeBase(api, workdir, tip, target);
    if (!base) {
      skipped.push({ id, reason: SKIP_REASON.UNREADABLE });
      continue;
    }
    const commits = commitsBetween(api, workdir, base, tip);
    if (!commits) {
      skipped.push({ id, reason: SKIP_REASON.UNREADABLE });
      continue;
    }
    // Zero commits means the tip IS an ancestor of the target: contained-settle's case, not ours.
    if (commits.length === 0) {
      skipped.push({ id, reason: SKIP_REASON.CONTAINED });
      continue;
    }
    const titles = commits.map((commit) => commit.subject);

    // 3. Arm "titles".
    const supersededBy = titleArm({ api, cwd: workdir, target, job, titles, jobs: list });
    if (supersededBy !== null) {
      superseded.push({ id, supersededBy, detectedBy: DETECTED_BY.TITLE_MATCH, titles });
      continue;
    }
    // 4. Arm "content".
    if (contentArm({ api, cwd: workdir, target, tip, base })) {
      superseded.push({ id, supersededBy: null, detectedBy: DETECTED_BY.CONTENT_CONTAINED, titles });
      continue;
    }
    // Neither arm proved it: the job is left exactly where it is and reported as skipped.
    skipped.push({ id, reason: SKIP_REASON.NOT_SUPERSEDED });
  }
  return { superseded, skipped };
}

// The `landedAs` destination pointer a retirement writes (provenance.js's record shape): where the
// held job's work ended up. `jobId` names the superseding landed job (`null` for the content arm),
// `commit` this job's own tip whose content was proven present.
function landedAsRecord(job, hit) {
  return {
    jobId: hit.supersededBy === undefined ? null : hit.supersededBy,
    branch: job && typeof job.branch === 'string' && job.branch ? job.branch : null,
    commit: job && typeof job.tip === 'string' && job.tip ? job.tip : null,
    detectedBy: hit.detectedBy,
    at: queue.nowIso(),
  };
}

// The retirement patch for a NON-retirable-but-non-terminal record. It is byte-for-byte the record
// `queue/parts/02-main-red.js#retireJobLocked` builds for a `blocked` job: `canceled`, no reason, the
// same `retiredBy` shape, and the same `canceled` timestamp — but written through `queue.finishJob`
// (see `retireHeldJob` below for why).
function heldRetirementPatch(job, { jobId = null, actor = null, landedAs } = {}) {
  const at = queue.nowIso();
  return {
    state: 'canceled',
    reason: null,
    retiredBy: { kind: 'superseded', jobId: jobId === undefined ? null : jobId, actor, at, priorState: job.state },
    timestamps: { ...(job.timestamps || {}), canceled: at },
    ...(landedAs ? { landedAs } : {}),
  };
}

// The default retirement, through the QUEUE's own writers only (this module owns no queue state).
//
// `queue.retireJob` IS the queue's retirement transition, but `queue.RETIRABLE_STATES` is exactly
// `['blocked']` — a held record that is `queued` or `parked_conflict` is NOT terminal,
// so `retireJob` refuses it with `job_terminal` and nothing would ever move. The queue's own terminal
// write `queue.finishJob` accepts any non-terminal record, drops the id from `queue.json`'s order and
// appends the transition row in ONE write, so it is the API that can retire these records; the
// retirement RECORD (`retiredBy`, `landedAs`) is built here and travels in that same write.
function retireHeldJob(root, id, opts = {}) {
  const job = queue.readJob(root, id);
  if (!job) throw gitLib.landingError('job_not_found', `no landing job ${JSON.stringify(id)} in ${root}`, { jobId: id, root });
  if (queue.RETIRABLE_STATES.includes(job.state)) return queue.retireJob(root, id, opts);
  return queue.finishJob(root, id, heldRetirementPatch(job, opts));
}

// sweepSupersededHeld({ root, cwd, target, targetTip, listJobs, retireJob, appendMetric, git, limit })
//   runs `findSupersededHeld` over the bound job list and RETIRES every hit. One metrics row per
//   retirement records WHY (`holdReason`) and on what evidence (`detectedBy`, `titles`).
//
// A retire that throws (the job is already terminal, or a race moved it) is REPORTED and skipped —
// never fatal to the sweep, and never a fabricated settlement. Nothing is cancelled whose evidence
// could not be read: `findSupersededHeld` only ever returns a hit it could PROVE.
function sweepSupersededHeld({
  root, cwd, target, targetTip, listJobs, retireJob, appendMetric, git, limit = 200, actor = DEFAULT_ACTOR,
} = {}) {
  const list = typeof listJobs === 'function' ? listJobs : queue.listJobs;
  const retire = typeof retireJob === 'function' ? retireJob : retireHeldJob;
  const metric = typeof appendMetric === 'function' ? appendMetric : queue.appendMetric;
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : 200;
  const jobs = (list(root) || []).filter((job) => job && typeof job === 'object');
  const found = findSupersededHeld({ cwd, targetTip, jobs, git, limit: cap });
  const retired = [];
  const failed = [];
  for (const hit of found.superseded) {
    const job = jobs.find((candidate) => candidate.id === hit.id) || null;
    try {
      retire(root, hit.id, {
        kind: 'superseded',
        jobId: hit.supersededBy,
        actor,
        cwd, target, targetTip,
        landedAs: landedAsRecord(job, hit),
      });
    } catch (error) {
      /* REPORT: a throw here (already terminal, or a race that moved the job) is never fatal to the
         sweep and never a settlement — the job is left where it is, logged, and the sweep continues. */
      console.error(`[landing] superseded-held sweep: could not retire job ${hit.id}: ${error && error.message ? error.message : String(error)}`);
      failed.push(hit.id);
      continue;
    }
    metric(root, {
      event: METRIC_EVENT,
      jobId: hit.id,
      supersededBy: hit.supersededBy,
      detectedBy: hit.detectedBy,
      holdReason: holdReasonOf(job),
      titles: hit.titles,
    });
    retired.push(hit.id);
  }
  return { superseded: found.superseded, skipped: found.skipped, retired, failed, scanned: Math.min(heldCandidates(jobs).length, cap) };
}

module.exports = {
  DEFAULT_ACTOR,
  METRIC_EVENT,
  DETECTED_BY,
  HELD_STATES,
  SKIP_KINDS,
  SKIP_REASON,
  findSupersededHeld,
  sweepSupersededHeld,
};
