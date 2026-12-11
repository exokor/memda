'use strict';
// A QUEUED red-fixer landing job whose red is ALREADY FIXED is dead work, and
// nothing ever removed the ones that lost the race.
//
// THE RULE, IN ONE SENTENCE: a `queued` (never-started, held or not) red-fixer job — whose fix-request
// id comes from its branch (`fix/red-<id>` / `fix/red-<id>-a<N>`), else from the `red-fixer <id>` token
// in its title or its tip commit's message — is SUPERSEDED, and is retired `canceled` through the
// queue's own writers, when its request is CLOSED FOR A FIXED REASON (see `FIXED_CLOSE_REASONS`: a close
// like `quarantined`/`job_canceled`/a free-text operator close does NOT count), or already carries a
// `fixLanded` commit that is NOT this job's own tip and IS an ancestor of the target.
//
// WHY. One red draws several fixer attempts (`a1..a9`) and a human red-fix lane, and the queue's
// `fix-landed.js` pass stamps `fixLanded` / the request's close the moment any one of them lands
// (`fix-request.js#closeFixRequest`). Every remaining queued fixer job for that request is then
// redundant: running it re-gates a change the target already carries, or conflicts with the fix that
// landed. Nothing swept them, so they clogged the queue and the fence.
//
// EVIDENCE-ONLY, like its siblings (`superseded-held.js`, `parked-redrive.js`): a request file (or a
// tip / target) this module cannot read is NEVER a settlement — the job is reported in `skipped` and
// left exactly where it is. Nothing here gates, builds a train, touches the window or writes a verdict;
// the retirement goes through the queue's own writers and the sweep never throws (REPORT).

const gitLib = require('./git');
const queue = require('./queue');
const state = require('./state');
const fixRequest = require('./fix-request');
// The ONE "kind whose work is not a comparable branch of commits" vocabulary, reused from the sibling
// held-supersession sweep rather than re-spelled here (a `sync` publishes a tip, a `revert` carries its
// own inverse semantics, a `quarantine` edits a ledger — none is a branch of fixer commits).
const { SKIP_KINDS } = require('./superseded-held');

// The `actor` every retirement records, and the metrics event name — both stable identifiers.
const DEFAULT_ACTOR = 'superseded-fixer-sweep';
const METRIC_EVENT = 'fixer_job_superseded';

// The one state this sweep acts on: a job the runner has NOT started and NOT finished. `queued` is the
// only such state — `in_progress` is running, `forwarded`/`forwarding` have left this box, and every
// other state in `queue.JOB_STATES` is terminal (owned by its own transition). A held job is `queued`
// with a `hold` beside it, so "held or not" is the same set.
const CANDIDATE_STATE = 'queued';

// The retirement reasons (`retiredBy.reason`) — the two ways a fixer job is proven stale.
const REASON = Object.freeze({
  CLOSED: 'fix_request_closed',
  LANDED: 'fix_landed',
});

// Why a fixer job was NOT retired this pass. Every one is "read it and left it alone" — `unreadable` is
// "the evidence could not be read" (never a settlement), `contained` is "the tip is already an ancestor
// of the target, so this is contained-settle's case, not ours", `not-superseded` is "read fine, the
// request is open and no other commit landed its fix", `closed-not-fixed` is "the request IS closed, but
// for a reason that does NOT mean the red is fixed", and `retire-failed` is "the queue refused the write"
// (a race moved the job under us).
const SKIP_REASON = Object.freeze({
  UNREADABLE: 'unreadable',
  CONTAINED: 'contained',
  NOT_SUPERSEDED: 'not-superseded',
  CLOSED_NOT_FIXED: 'closed-not-fixed',
  RETIRE_FAILED: 'retire-failed',
});

// A fix request can be CLOSED for reasons that do NOT mean the red is fixed — `quarantined` (the red was
// only quarantined, so a queued fixer job may still be its real fix), `job_canceled`, and free-text
// operator closes (a ruling that says to stop notifying). Retiring a fixer job on one of THOSE
// would throw away work on a red that is still red, so only an EXPLICIT "the red is fixed" reason counts.
//
// The measured fixed closes in the store: `released` (the quarantine release — the request's own
// closing step), `already_green`, `fixed`, and `fence_advanced` (the fence passed the request's own
// `verifierTip`, which is itself the proof), plus `row_absent_at_target` (an overdue alarm whose row
// the landing target no longer names: `released`'s precise form). A free-text close is treated as fixed only when it SAYS so —
// the two spellings the store uses. Everything else is `closed-not-fixed`: the job is left exactly where
// it is.
const FIXED_CLOSE_REASONS = Object.freeze(['released', 'row_absent_at_target', 'already_green', 'fixed', 'fence_advanced']);
const FIXED_CLOSE_TEXT_PREFIXES = Object.freeze(['already_green']);
const FIXED_CLOSE_TEXT_NEEDLES = Object.freeze(['fixed on main', 'already fixed on main']);

// Is this close REASON a "the red is fixed" reason? PURE. Case-sensitive on purpose: the enum values are
// fixed literals, and a free-text close is matched by its own literal spellings.
function isFixedCloseReason(reason) {
  if (typeof reason !== 'string') return false;
  const text = reason.trim();
  if (!text) return false;
  if (FIXED_CLOSE_REASONS.includes(text)) return true;
  if (FIXED_CLOSE_TEXT_PREFIXES.some((prefix) => text.startsWith(prefix))) return true;
  return FIXED_CLOSE_TEXT_NEEDLES.some((needle) => text.includes(needle));
}

// The request id is the 16 lowercase hex `fix-request.js#requestId` mints. From a BRANCH it sits right
// after `fix/red-`; the attempt suffix (`-a<N>`) or a `-release` marker may follow. From a TITLE or a
// commit message the fixed token is `red-fixer <id>` — the SAME spelling `fix-landed.js#RED_FIXER_RE`
// reads, re-spelled here because that module exports no such pattern.
const BRANCH_ID_RE = /^fix\/red-([0-9a-f]{16})(?:-|$)/;
const TOKEN_RE = /\bred-fixer ([0-9a-f]{16})\b/g;
// A `-release` branch is the request's OWN closing step (the quarantine release) and is decided by the
// release sweep — it is never a fixer job this module may cancel.
const RELEASE_SUFFIX = '-release';

// The three git readers this module needs, defaulted to the directory's own leaf module. A caller may
// inject its own through `deps` (`{ git }` or the three functions directly) exactly as the sibling
// sweeps allow.
const DEFAULT_GIT = Object.freeze({
  runGitRaw: gitLib.runGitRaw,
  isAncestor: gitLib.isAncestor,
  revParseOrNull: gitLib.revParseOrNull,
});

function pickFn(candidate, fallback) {
  return typeof candidate === 'function' ? candidate : fallback;
}

// `deps` may carry the git seam as `deps.git = {…}` or as the three functions directly; anything
// missing falls back to the real `./git` helpers.
function normalizeGit(deps) {
  const src = deps && typeof deps === 'object'
    ? (deps.git && typeof deps.git === 'object' ? deps.git : deps)
    : null;
  if (!src) return DEFAULT_GIT;
  return {
    runGitRaw: pickFn(src.runGitRaw, DEFAULT_GIT.runGitRaw),
    isAncestor: pickFn(src.isAncestor, DEFAULT_GIT.isAncestor),
    revParseOrNull: pickFn(src.revParseOrNull, DEFAULT_GIT.revParseOrNull),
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
    /* expected: git could not answer for this probe (no git, an object gone under us) — "no answer" is
       not evidence, so the caller reports the job and never settles it. */
    void error;
    return null;
  }
}

// Resolve a revision to a commit oid, or null. The `^{commit}` peel is load-bearing (the same reason
// `parked-redrive.js` documents): `git rev-parse --verify --quiet <40-hex>` echoes a PHANTOM oid with
// status 0, so a bare resolve would treat a commit that is not in the repository as evidence.
function resolveRev(api, cwd, rev) {
  if (typeof rev !== 'string' || !rev) return null;
  try {
    const value = api.revParseOrNull(cwd, `${rev}^{commit}`);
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

// The id a branch names, or null. Matches the first 16 hex right after `fix/red-`, tolerating an
// attempt/`-release` (or any other `-`-prefixed) suffix, so `fix/red-<id>`, `fix/red-<id>-a3` and
// `fix/red-<id>-release` all yield `<id>`.
function requestIdFromBranch(branch) {
  const match = BRANCH_ID_RE.exec(String(branch == null ? '' : branch));
  return match ? match[1] : null;
}

// The first `red-fixer <id>` token in a title or commit message, or null.
function requestIdFromText(text) {
  const match = TOKEN_RE.exec(String(text == null ? '' : text));
  TOKEN_RE.lastIndex = 0; // `TOKEN_RE` is global (stateful) — reset before the next caller
  return match ? match[1] : null;
}

// The `red-fixer <id>` token in the job's TIP commit message (subject and body), or null. One bounded
// `git log -1` per job that needs it — a job whose branch and title already name the id pays nothing.
function requestIdFromTip(api, cwd, tip) {
  if (typeof tip !== 'string' || !tip) return null;
  return requestIdFromText(readGit(api, cwd, ['log', '-1', '--format=%B', tip]));
}

// The fix-request id a job names: its branch first, then its title, then its tip commit's message.
function fixRequestIdOf(api, cwd, job) {
  return requestIdFromBranch(job.branch)
    || requestIdFromText(job.title)
    || requestIdFromTip(api, cwd, job.tip);
}

// The records this module considers at all: `queued` (held or not), not a `-release` branch (the
// request's own closing step), and not a kind whose work is not a comparable branch of commits.
function looksLikeFixerJob(job) {
  return Boolean(job) && typeof job === 'object'
    && job.state === CANDIDATE_STATE
    && !(typeof job.branch === 'string' && job.branch.endsWith(RELEASE_SUFFIX))
    && !SKIP_KINDS.includes(job.kind);
}

// The verdict for ONE candidate: `{ superseded: { reason, commit?, closeReason? } }` or `{ skip: reason }`.
// Pure apart from the injected git readers. Ordered so the cheapest/most-certain evidence decides first:
//   (1) the tip is already an ANCESTOR of the target -> contained-settle's case, never ours;
//   (2) the request is CLOSED FOR A FIXED REASON (`FIXED_CLOSE_REASONS` / a stating free text) -> its red
//       is fixed by decision, the job is stale. A close for any OTHER reason (`quarantined`,
//       `job_canceled`, a free-text operator close) means the red may still be red -> `closed-not-fixed`,
//       the job is left exactly where it is;
//   (3) the request carries a `fixLanded` commit that is NOT this job's own tip and IS an ancestor of
//       the target -> the fix landed under another job, so this one is stale;
//   (4) otherwise the job stays exactly where it is.
function verdictFor({ api, cwd, targetOid, job, record }) {
  const tip = resolveRev(api, cwd, job.tip);
  if (tip && targetOid && isAncestorOf(api, cwd, tip, targetOid) === true) {
    return { skip: SKIP_REASON.CONTAINED };
  }
  if (record.closed) {
    const closeReason = record.closed.reason === undefined || record.closed.reason === null
      ? null
      : String(record.closed.reason);
    if (isFixedCloseReason(closeReason)) return { superseded: { reason: REASON.CLOSED, closeReason } };
    return { skip: SKIP_REASON.CLOSED_NOT_FIXED };
  }
  const landedRev = record.fixLanded && record.fixLanded.commit;
  if (landedRev) {
    const landedOid = resolveRev(api, cwd, landedRev)
      || (typeof landedRev === 'string' && landedRev ? landedRev : null);
    const ownTip = tip || (typeof job.tip === 'string' && job.tip ? job.tip : null);
    const isOwnTip = Boolean(landedOid && ownTip && String(landedOid) === String(ownTip));
    if (!isOwnTip && landedOid && targetOid && isAncestorOf(api, cwd, landedOid, targetOid) === true) {
      return { superseded: { reason: REASON.LANDED, commit: String(landedOid) } };
    }
  }
  return { skip: SKIP_REASON.NOT_SUPERSEDED };
}

// The default request reader: `fix-request.js`'s own file naming (`fixRequestFile`) plus the state
// module's safe reader (a missing/torn/malformed file is null, never a throw). NO new sync fs call site
// is added — the read happens inside `state.readJsonSafe`, which already owns the ledger.
function defaultReadFixRequest(root, id) {
  return state.readJsonSafe(fixRequest.fixRequestFile(root, id));
}

// The retirement patch for a NON-retirable-but-non-terminal record — byte-for-byte the record
// `queue/parts/02-main-red.js#retireJobLocked` builds for a `blocked` job, with this sweep's `retiredBy`
// shape: `canceled`, no reason, and the same `canceled` timestamp, written through `queue.finishJob`
// (see `retireFixerJob` for why).
function fixerRetirementPatch(job, { fixRequestId, reason, closeReason, actor, at }) {
  return {
    state: 'canceled',
    reason: null,
    retiredBy: {
      kind: 'superseded',
      reason,
      fixRequestId: fixRequestId === undefined ? null : fixRequestId,
      // The request's own close reason, kept so a reader can tell WHY the red was judged fixed (the
      // allow-listed enum value or the stating free text). Null for the `fix_landed` arm.
      closeReason: closeReason === undefined ? null : closeReason,
      actor,
      at,
      priorState: job.state,
    },
    timestamps: { ...(job.timestamps || {}), canceled: at },
  };
}

// The retirement, through the QUEUE's own writers only (this module owns no queue state).
//
// `queue.retireJob` IS the queue's retirement transition, but `queue.RETIRABLE_STATES` is exactly
// `['blocked']` — a `queued` fixer job is NOT terminal, so `retireJob` refuses it with `job_terminal`
// and nothing would ever move. The queue's own terminal write `queue.finishJob` accepts any non-terminal
// record, drops the id from `queue.json`'s order and appends the transition row in ONE write, so it is
// the API that can retire these records; the retirement RECORD (`retiredBy`) is built here and travels
// in that same write. (The `retireJob` branch is kept for a state that ever becomes retirable, exactly
// as `superseded-held.js#retireHeldJob` keeps it.)
function retireFixerJob(root, id, opts = {}) {
  const job = queue.readJob(root, id);
  if (!job) throw gitLib.landingError('job_not_found', `no landing job ${JSON.stringify(id)} in ${root}`, { jobId: id, root });
  if (queue.RETIRABLE_STATES.includes(job.state)) {
    return queue.retireJob(root, id, { kind: 'superseded', jobId: null, actor: opts.actor, landedAs: null });
  }
  return queue.finishJob(root, id, fixerRetirementPatch(job, opts));
}

// sweepSupersededFixers({ root, cwd, target, targetTip, listJobs, readFixRequest, now, deps, limit })
//   root            the landing directory (`<root>/jobs`, `<root>/metrics`)
//   cwd             the repository the job tips and `targetTip` live in
//   target          the target branch name, for reporting only
//   targetTip       the target's resolved commit, or null/'' when it did not resolve
//   listJobs        the queue reader (default `queue.listJobs`)
//   readFixRequest  `(root, id) -> record|null` (default `fix-request.js`'s own reader)
//   now             the clock, in ms (default `Date.now()`)
//   deps            the git seam (`{ git }` or `{ runGitRaw, isAncestor, revParseOrNull }`)
//   limit           the bound on the fixer candidates scanned (default 100)
// -> { retired: string[], skipped: [{id, reason}], scanned: number }.
//   Nothing is scanned, and the sweep is a no-op, off a missing repository or an unresolved target tip
//   (no ancestry claim is made off a missing ref). A retire that throws (already terminal, or a race
//   that moved the job) is REPORTED and recorded as `retire-failed`, never fatal to the sweep.
function sweepSupersededFixers({
  root, cwd, target, targetTip, listJobs, readFixRequest, now = Date.now(), deps = null, limit = 100,
} = {}) {
  const api = normalizeGit(deps);
  const list = pickFn(listJobs, queue.listJobs);
  const read = pickFn(readFixRequest, defaultReadFixRequest);
  const retired = [];
  const skipped = [];
  const workdir = typeof cwd === 'string' && cwd ? cwd : null;
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : 100;
  const targetOid = workdir ? resolveRev(api, workdir, targetTip) : null;
  // No repository, or a target tip this build cannot resolve, is "nothing can be proven": nothing is
  // claimed off a missing ref, exactly as the sibling sweeps treat it.
  if (!workdir || !targetOid) return { retired, skipped, scanned: 0 };

  const at = new Date(Number.isFinite(Number(now)) ? Number(now) : Date.now()).toISOString();
  const all = (typeof list === 'function' ? list(root) : []) || [];

  // The candidates are the fixer-shaped jobs that NAME a request, bounded to `limit`. Resolving the id
  // (and reading a tip message when branch/title do not carry one) is per-job work, so the cap is
  // applied as candidates are collected — the queue holds thousands of terminal rows this never touches.
  const candidates = [];
  for (const job of all) {
    if (!looksLikeFixerJob(job)) continue;
    const fixRequestId = fixRequestIdOf(api, workdir, job);
    if (!fixRequestId) continue; // a queued job that names no request is not this sweep's business
    candidates.push({ job, fixRequestId });
    if (candidates.length >= cap) break;
  }

  for (const { job, fixRequestId } of candidates) {
    const id = job.id;
    // An unreadable request (missing filesystem entry or torn JSON) is reported and NEVER settled.
    let record = null;
    try {
      record = read(root, fixRequestId);
    } catch (error) {
      /* REPORT: a reader that throws proves nothing — the job stays queued and is reported `unreadable` */
      void error;
      record = null;
    }
    if (!record || typeof record !== 'object') {
      skipped.push({ id, reason: SKIP_REASON.UNREADABLE });
      continue;
    }
    const verdict = verdictFor({ api, cwd: workdir, targetOid, job, record });
    if (verdict.skip) {
      skipped.push({ id, reason: verdict.skip });
      continue;
    }
    try {
      retireFixerJob(root, id, {
        fixRequestId,
        reason: verdict.superseded.reason,
        closeReason: verdict.superseded.closeReason === undefined ? null : verdict.superseded.closeReason,
        actor: DEFAULT_ACTOR,
        at,
      });
    } catch (error) {
      /* REPORT: a throw here (already terminal, or a race that moved the job) is never fatal to the
         sweep and never a settlement — the job is left where it is, logged, and the sweep continues. */
      console.error(`[landing] superseded-fixer sweep: could not retire job ${id}: ${error && error.message ? error.message : String(error)}`);
      skipped.push({ id, reason: SKIP_REASON.RETIRE_FAILED });
      continue;
    }
    queue.appendMetric(root, {
      event: METRIC_EVENT,
      jobId: id,
      fixRequestId,
      reason: verdict.superseded.reason,
      closeReason: verdict.superseded.closeReason === undefined ? null : verdict.superseded.closeReason,
      priorState: job.state,
      branch: typeof job.branch === 'string' ? job.branch : null,
      fixCommit: verdict.superseded.commit || null,
      actor: DEFAULT_ACTOR,
      at,
      target: target === undefined ? null : target,
    });
    retired.push(id);
  }

  return { retired, skipped, scanned: candidates.length };
}

module.exports = {
  DEFAULT_ACTOR,
  METRIC_EVENT,
  CANDIDATE_STATE,
  REASON,
  SKIP_REASON,
  // The close reasons that DO mean "the red is fixed" — the one allow-list rule 2 reads, exported so a
  // caller (and the tests) can spell it once.
  FIXED_CLOSE_REASONS,
  isFixedCloseReason,
  looksLikeFixerJob,
  requestIdFromBranch,
  requestIdFromText,
  fixRequestIdOf,
  verdictFor,
  fixerRetirementPatch,
  retireFixerJob,
  sweepSupersededFixers,
};
