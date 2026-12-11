'use strict';

// The landing queue tools.
// CTM owns the queue (`GET /api/landing/status`, `POST /api/landing/submit`); these
// are thin shapers over ctm-context-client's two calls. The caller identity they default `session`
// to is injected by the stdio proxy (CALLER_IDENTITY_TOOLS in llm/worker-mcp-routing.js).
//
const path = require('node:path');
// The ONE CTM-leg classifier; the ONE wait-budget policy shared with the stdio proxy and
// the worker wait handler. The shared policy module has no imports, so this dependency
// cannot introduce a cycle.
const { asCtmUnreachable, normalizeWaitToolBudget } = require('./mcp-resumable-wait');

// Terminal job states, copied from CTM's CANONICAL vocabulary —
// packages/ctm/lib/landing/queue/init/01.js#TERMINAL_STATES, which lib/landing/ctm-view.js
// re-exports. COPIED, not required: Memda must never import a CTM module,
// so this is one of the two shims the CTM-side gate `bin/landing-state-vocab-lint.js` allowlists.
//
// This list fixes two things here. The comment
// used to claim this mirrors ctm-view.js's TERMINAL_STATES — it did not: ctm-view.js has included
// `parked_conflict` and this copy did not, so a PARKED job was advertised to its own
// submitter as live queue work forever and `memda_landing_wait` never woke on it (a park was not
// "terminal" to any Memda reader). Keep this list identical to the canonical one.
const TERMINAL_LANDING_STATES = Object.freeze(['landed', 'failed', 'blocked', 'canceled', 'parked_conflict']);
// The HANDED-OFF half of the vocabulary (`forwarded`/`forwarding`, CTM's
// `HANDED_OFF_STATES`). NOT terminal — the integrator owns the outcome, and the job must still be
// followed to it — but not live queue work on this box either, so every reader that answers "is this my
// live queue work?" excludes it.
const HANDED_OFF_LANDING_STATES = Object.freeze(['forwarded', 'forwarding']);
// The context-hint status read is a hard 300 ms budget -- a slow CTM must never delay a
// preflight, and a miss simply omits the line.
const LANDING_HINT_BUDGET_MS = 300;
// The wait polls the status route every 5 s (first poll immediate), never a tight loop.
const LANDING_WAIT_POLL_MS = 5000;
const LANDING_WAIT_MAX_MS = 540000;

// "Never drop an argument silently on a write tool" (a caller can pass an unknown key such as `cwd=`
// to memda_landing_submit; the unknown key is dropped, and the CALLER SESSION's own worktree branch
// is queued instead of the one the caller named). A write tool therefore refuses any argument name
// it does not accept -- typing the names it did get and the names it takes -- BEFORE it calls CTM.
// `parent_agent_session_id` is on both lists because the stdio proxy writes the caller identity
// there for every landing tool (llm/worker-mcp-routing.js CALLER_IDENTITY_TOOLS); read tools are
// untouched.
const SUBMIT_ACCEPTED_ARGS = Object.freeze(['session', 'branch', 'priority', 'reason', 'worktree', 'cwd', 'timeout_ms', 'parent_agent_session_id']);
// `land_env` is the merge tool's `LAND_*` allowlist (see executeLandingOwnerMerge below) --
// CTM is its one validator, so it is forwarded verbatim and never inspected here.
const OWNER_MERGE_ACCEPTED_ARGS = Object.freeze(['session', 'quote', 'branch', 'land_env', 'timeout_ms', 'parent_agent_session_id']);

function unknownArguments(args, accepted) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const allowed = new Set(accepted);
  return Object.keys(args).filter((name) => !allowed.has(name)).sort();
}

function unknownArgumentRefusal(names, accepted) {
  return { ok: false, error: 'unknown_argument', names, accepted: [...accepted] };
}

// The caller's CTM session id: an explicit `session`, else the stdio proxy's injected
// `parent_agent_session_id` (the same identity mechanism the delegate tools use). `context`
// is the transport context (`executeTool`'s third argument); it is consulted only as a fallback for
// transports that carry the identity there rather than in the tool arguments.
function callerLandingSessionId(args = {}, context = {}) {
  for (const value of [args.session, args.parent_agent_session_id, context && context.parentAgentSessionId, context && context.ctmSessionId]) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

// The job row is relayed verbatim, so the batch fields CTM's `jobSummary` carries
// (`batch: { id, members, attempt, index }`, null for a singleton) ride along without a second shape
// here. A row written by an older CTM simply has no `batch` key.
function landingJobById(status, jobId) {
  const jobs = status && Array.isArray(status.jobs) ? status.jobs : [];
  for (const job of jobs) {
    if (job && String(job.id) === jobId) return job;
  }
  return null;
}

// --- A BOUNDED agent view over CTM's status body -----------------
//
// CTM's `GET /api/landing/status` body is its UI read model: every job is the FULL record (each
// carrying the whole `gate` object) plus a `forSession` view for every live session. A large call
// can reach six figures of JSON characters -- past Claude Code's tool-result limit -- so the agent could not
// read its own job. The tool now projects that body into a compact view; the raw body stays
// available behind fetchLandingStatusRaw for the callers that genuinely need it (executeLandingConflicts
// reads radar.pairs and forSession[session].radar off the full body).
const LANDING_STATUS_MAX_CHARS = 24000;
const LANDING_STATUS_DEFAULT_LIMIT = 20;
const LANDING_STATUS_MAX_LIMIT = 50;
// At most this many of the caller's OWN terminal jobs ride ahead of other sessions' rows.
const LANDING_STATUS_MINE_TERMINAL_MAX = 5;

// Raw relay, unchanged behaviour: the full CTM body, verbatim.
async function fetchLandingStatusRaw(ctmContextClient, args = {}, context = {}) {
  const session = callerLandingSessionId(args, context);
  const repo = typeof args.repo === 'string' && args.repo ? args.repo : undefined;
  return ctmContextClient.landingStatus({ repo, session: session || undefined, timeoutMs: args.timeout_ms || 30000 });
}

// The latest ISO value in a job's `timestamps` map, or null. Anything unparseable is ignored.
function latestLandingTimestamp(timestamps) {
  if (!timestamps || typeof timestamps !== 'object' || Array.isArray(timestamps)) return null;
  let best = null;
  let bestMs = -Infinity;
  for (const value of Object.values(timestamps)) {
    if (typeof value !== 'string' || !value) continue;
    const ms = Date.parse(value);
    if (!Number.isFinite(ms) || ms <= bestMs) continue;
    bestMs = ms;
    best = value;
  }
  return best;
}

// The submitter's short name. A CTM session id (a uuid) keeps its first 8 characters, exactly as
// before. An outside-CTM caller (`ext:<harness>:<provider id>`) keeps the whole `ext:<harness>:`
// prefix plus the first 8 characters of its provider id, so the row names the harness and two ext
// sessions stay apart (slicing the whole id at 8 printed every Claude caller as "ext:clau").
const EXT_SUBMITTER_RE = /^(ext:[a-z]+:)(.+)$/;
function shortSubmitter(session) {
  if (!session) return null;
  const ext = EXT_SUBMITTER_RE.exec(session);
  return ext ? ext[1] + ext[2].slice(0, 8) : session.slice(0, 8);
}

// The row's hold REASON, exactly as `land status` reads it (`bin/land.js` ~:1336):
// `hold: job.hold === undefined ? queue.remoteHoldDetail(job) : job.hold`. A job's OWN hold rides
// verbatim; a job with no top-level `hold` falls back to the DERIVED remote hold the integrator wrote
// (`forwarded.remoteHold`, `queue-read-models.js#remoteHoldDetail`) — the same record, so a mirror job
// HELD on the integrator shows the hold here too. `null` for a job that carries neither.
function landingRowHoldReason(job) {
  const own = job.hold;
  // The `=== undefined` test is deliberate (land.js): an explicit `hold: null` is the job's own answer
  // and is never overridden by the forwarded record.
  const record = own === undefined
    ? (job.forwarded && typeof job.forwarded === 'object' ? job.forwarded.remoteHold : null)
    : own;
  return record && typeof record === 'object' && record.reason !== undefined && record.reason !== null
    ? record.reason
    : null;
}

// One compact row. A malformed row yields nulls, never a throw.
function landingStatusRow(job, session) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) {
    return { id: null, branch: null, state: null, reason: null, priority: null, position: null, submitter: null, updatedAt: null, verdict: null, hold: null, mine: false };
  }
  const submittedBy = job.submittedBy && typeof job.submittedBy === 'object' ? job.submittedBy : null;
  const submitterSession = submittedBy && typeof submittedBy.session === 'string' ? submittedBy.session : '';
  const hold = landingRowHoldReason(job);
  return {
    id: job.id === undefined ? null : job.id,
    branch: job.branch === undefined ? null : job.branch,
    state: job.state === undefined ? null : job.state,
    reason: job.reason === undefined ? null : job.reason,
    priority: job.priority === undefined ? null : job.priority,
    position: Number.isInteger(job.position) ? job.position : null,
    submitter: shortSubmitter(submitterSession),
    updatedAt: latestLandingTimestamp(job.timestamps),
    verdict: job.verdict === undefined ? null : job.verdict,
    hold,
    mine: !!session && submitterSession === session,
  };
}

// Newest `updatedAt` first (a missing/unparseable one sorts last), body order breaking ties.
function landingRowsNewestFirst(entries) {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const ams = a.entry.row.updatedAt ? Date.parse(a.entry.row.updatedAt) : NaN;
      const bms = b.entry.row.updatedAt ? Date.parse(b.entry.row.updatedAt) : NaN;
      const av = Number.isFinite(ams) ? ams : -Infinity;
      const bv = Number.isFinite(bms) ? bms : -Infinity;
      if (av !== bv) return bv - av;
      return a.index - b.index;
    })
    .map((wrapped) => wrapped.entry);
}

// Selection order: active jobs (queued/in_progress) -- `queue.order` first, then any remaining
// active job -- then the caller's own terminal jobs (newest first, at most
// LANDING_STATUS_MINE_TERMINAL_MAX), then every other job (newest first).
//
// "active" is the LOCAL queue's work, which is exactly what `queued`/`in_progress` mean —
// there is deliberately no third kind of live queue work. A HANDED-OFF job (`forwarded`/`forwarding`)
// belongs with the caller's own terminal rows: it is not running here any more, and it is the caller's
// own news, not someone else's. Before this change it fell into `rest` — ranked below other people's
// work, and advertised as live queue work — which is the mirror half of the incident.
//
// Parity: a MIRROR job the integrator has HELD after a forward (`forwarded.remoteHold`) is still
// a HANDED-OFF job — its outcome is on the integrator, not in this box's queue — so it sorts with the
// other handed-off rows, exactly as `packages/ctm/lib/landing/ctm-view.js#pickJob` (~:128) reads it
// (`isHandedOff(job) || job.forwarded.remoteHold`). CTM surfaces the job as `state: 'held'`, a word this
// box's vocabulary does not carry, so the RAW record is the test here too: without it a held forwarded
// job fell through to `rest`. Change nothing else about the order.
function isHandedOffLandingJob(job, state) {
  if (HANDED_OFF_LANDING_STATES.includes(state)) return true;
  return Boolean(job && typeof job === 'object' && job.forwarded && job.forwarded.remoteHold);
}

function landingStatusOrderRows(jobs, session, queueOrder) {
  const active = [];
  const mineTerminal = [];
  const rest = [];
  jobs.forEach((job, index) => {
    const row = landingStatusRow(job, session);
    const state = job && typeof job === 'object' ? job.state : null;
    if (state === 'queued' || state === 'in_progress') {
      active.push({ job, row, index });
    } else if ((TERMINAL_LANDING_STATES.includes(state) || isHandedOffLandingJob(job, state)) && row.mine) {
      mineTerminal.push({ job, row, index });
    } else {
      rest.push({ job, row, index });
    }
  });
  const ordered = [];
  const used = new Set();
  for (const id of queueOrder) {
    for (const entry of active) {
      if (!used.has(entry.index) && String(entry.job.id) === String(id)) {
        used.add(entry.index);
        ordered.push(entry);
        break;
      }
    }
  }
  for (const entry of active) {
    if (!used.has(entry.index)) {
      used.add(entry.index);
      ordered.push(entry);
    }
  }
  return ordered
    .concat(landingRowsNewestFirst(mineTerminal).slice(0, LANDING_STATUS_MINE_TERMINAL_MAX))
    .concat(landingRowsNewestFirst(rest));
}

// A non-number limit is the default; a number is clamped to [1, LANDING_STATUS_MAX_LIMIT].
function normalizeLandingStatusLimit(limit) {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return LANDING_STATUS_DEFAULT_LIMIT;
  const value = Math.trunc(limit);
  if (value < 1) return 1;
  if (value > LANDING_STATUS_MAX_LIMIT) return LANDING_STATUS_MAX_LIMIT;
  return value;
}

// Pure: CTM's status body -> the bounded agent view. `mine` is ONLY the caller's own
// forSession entry; no other session's view is ever echoed.
function projectLandingStatus(body, { session = '', limit = LANDING_STATUS_DEFAULT_LIMIT } = {}) {
  const status = body && typeof body === 'object' ? body : {};
  const allJobs = Array.isArray(status.jobs) ? status.jobs : [];
  const queueOrder = status.queue && Array.isArray(status.queue.order) ? status.queue.order : [];
  const forSession = status.forSession && typeof status.forSession === 'object' ? status.forSession : null;
  const mine = forSession && session && forSession[session] !== undefined ? forSession[session] : null;
  const rows = landingStatusOrderRows(allJobs, session, queueOrder)
    .slice(0, normalizeLandingStatusLimit(limit))
    .map((entry) => entry.row);
  const view = {
    ok: true,
    repo: status.repo,
    queue: status.queue,
    runner: status.runner,
    radar: status.radar,
    mine,
    jobs: rows,
    omitted: { jobs: allJobs.length - rows.length },
    next: "memda_landing_status({ job: '<id>' }) for one job's full record",
  };
  // The hard character ceiling: drop trailing rows (still well-formed JSON) until it fits.
  while (view.jobs.length > 0 && JSON.stringify(view).length > LANDING_STATUS_MAX_CHARS) {
    view.jobs.pop();
    view.omitted.jobs = allJobs.length - view.jobs.length;
  }
  return view;
}

function cloneLandingJson(value) {
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

// Pure: one job's full record, trimmed only where the record itself is oversized. The input
// is copied first -- the caller's body is never mutated.
function projectLandingJob(body, jobId) {
  const job = landingJobById(body || {}, jobId === undefined || jobId === null ? '' : String(jobId));
  if (!job) return { ok: false, error: 'job_not_found', job: jobId, next: `land inspect ${jobId}` };
  const detail = cloneLandingJson(job);
  const intersection = detail && detail.gate && detail.gate.intersection && typeof detail.gate.intersection === 'object'
    ? detail.gate.intersection
    : null;
  if (intersection && Array.isArray(intersection.outsideFailing) && intersection.outsideFailing.length > 20) {
    intersection.outsideFailingTotal = intersection.outsideFailing.length;
    intersection.outsideFailing = intersection.outsideFailing.slice(0, 20);
  }
  const result = {
    ok: true,
    repo: body ? body.repo : undefined,
    job: detail,
    inspect: `land inspect ${jobId}`,
  };
  if (JSON.stringify(result).length > LANDING_STATUS_MAX_CHARS) {
    const truncatedFields = [];
    if (detail.gate && detail.gate.files && typeof detail.gate.files === 'object' && detail.gate.files.cacheDecisions !== undefined) {
      delete detail.gate.files.cacheDecisions;
      truncatedFields.push('gate.files.cacheDecisions');
    }
    if (detail.attention && typeof detail.attention === 'object' && detail.attention.detail !== undefined) {
      delete detail.attention.detail;
      truncatedFields.push('attention.detail');
    }
    result.truncatedFields = truncatedFields;
  }
  return result;
}

// The tool entry point: `job` -> that job's full record, otherwise the bounded queue view.
async function executeLandingStatus(ctmContextClient, args = {}, context = {}) {
  const raw = await fetchLandingStatusRaw(ctmContextClient, args, context);
  // A structured refusal (ctm-context-client relays CTM's error body as a result) is relayed verbatim:
  // projecting it would rewrite `ok:false` as an empty `ok:true` queue and hide the refusal.
  if (!raw || typeof raw !== 'object' || raw.ok === false) return raw;
  const jobId = typeof args.job === 'string' ? args.job.trim() : '';
  if (jobId) return projectLandingJob(raw, jobId);
  return projectLandingStatus(raw, { session: callerLandingSessionId(args, context), limit: args.limit });
}

// Land submit is idempotent -- a second submit of the same tip returns the SAME job (the
// CLI/CTM answer it), so the answer is relayed verbatim either way.
// The two optional priority fields ride along as strings only. Nothing is validated
// here -- the CLI is the one validator (an unknown level or a missing reason for high/urgent is its
// exit 2, which CTM already maps to HTTP 400) -- and the client drops empty/absent values, so an
// unprioritized call still posts the historical `{session}` body.
// `branch` is the same shape: CTM's route validates the ref name (its 400 `branch_invalid`) and the
// CLI resolves `refs/heads/<name>` in the caller worktree. The name is trimmed here so a stray space
// from a caller is never mistaken for part of the ref.
// `worktree` (alias `cwd`) names the directory the submit must run in -- another worktree of the
// CALLER SESSION's own repository. CTM is the one validator (its 400 `worktree_invalid` /
// `worktree_foreign_repo`); here it is only trimmed and forwarded, and `worktree` wins over `cwd`.
async function executeLandingSubmit(ctmContextClient, args = {}, context = {}) {
  const unknown = unknownArguments(args, SUBMIT_ACCEPTED_ARGS);
  if (unknown.length) return unknownArgumentRefusal(unknown, SUBMIT_ACCEPTED_ARGS);
  const session = callerLandingSessionId(args, context);
  const branch = typeof args.branch === 'string' ? args.branch.trim() : '';
  const worktree = typeof args.worktree === 'string' && args.worktree.trim()
    ? args.worktree.trim()
    : (typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '');
  return ctmContextClient.landingSubmit({
    session: session || undefined,
    branch: branch || undefined,
    priority: typeof args.priority === 'string' ? args.priority : undefined,
    reason: typeof args.reason === 'string' ? args.reason : undefined,
    worktree: worktree || undefined,
    timeoutMs: args.timeout_ms || 30000,
  });
}

// `memda_landing_owner_merge`. CTM is the ONE
// authority: it attests the quote against the CALLING SESSION's own transcript and ledger
// and answers a typed refusal, so nothing is validated here -- the quote is passed through verbatim,
// and the caller session comes from the stdio proxy (never an argument, exactly like the submit tool).
async function executeLandingOwnerMerge(ctmContextClient, args = {}, context = {}) {
  const unknown = unknownArguments(args, OWNER_MERGE_ACCEPTED_ARGS);
  if (unknown.length) return unknownArgumentRefusal(unknown, OWNER_MERGE_ACCEPTED_ARGS);
  const session = callerLandingSessionId(args, context);
  const branch = typeof args.branch === 'string' ? args.branch.trim() : '';
  // Forwarded verbatim as `landEnv`. CTM owns the allowlist (`LAND_*` keys, token-shaped
  // string values) and answers 400 `land_env_invalid` naming the key, so nothing is filtered here —
  // a value this tool rejected on its own would be a second, silently divergent policy.
  const landEnv = args.land_env && typeof args.land_env === 'object' && !Array.isArray(args.land_env) ? args.land_env : undefined;
  return ctmContextClient.landingOwnerMerge({
    session: session || undefined,
    quote: typeof args.quote === 'string' ? args.quote : '',
    branch: branch || undefined,
    landEnv,
    timeoutMs: args.timeout_ms || 120000, // The CLI may make a merge commit before it answers
  });
}

// Conflicts are derived from ONE status call -- the repo-wide radar pairs plus this session's
// own radar rows.
async function executeLandingConflicts(ctmContextClient, args = {}, context = {}) {
  const session = callerLandingSessionId(args, context);
  // The FULL body -- radar.pairs and forSession[session].radar are exactly what the projected
  // tool view drops, so this must never read the projection (byte-for-byte unchanged output).
  const status = await fetchLandingStatusRaw(ctmContextClient, args, context);
  const radar = status && status.radar && typeof status.radar === 'object' ? status.radar : {};
  const forSession = status && status.forSession && typeof status.forSession === 'object' ? status.forSession : {};
  const entry = session ? forSession[session] : null;
  return {
    repo: status ? status.repo : undefined,
    pairs: Array.isArray(radar.pairs) ? radar.pairs : [],
    forSession: entry && entry.radar && Array.isArray(entry.radar.with) ? entry.radar.with : [],
  };
}

// Test seam ("the poll interval must be injectable for tests"): pollMs / now / sleep. Not a
// flag -- production always polls with the real clock and a real 5 s sleep.
let _landingWaitInjection = null;
function _setLandingWaitInjectionForTests(value) { _landingWaitInjection = value || null; }

function _defaultLandingSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Poll GET /api/landing/status until jobs[] has this id in a terminal state or the timeout
// passes. First poll is immediate; the loop is bounded by the deadline, never a spin.
// The budget is the caller's EXACT remaining
// time -- each request is capped at 30000 and each sleep at what is left -- and the deadline is
// re-checked at the loop head, so a poll that wakes late never buys another request. A zero budget
// is the one deliberate exception: exactly ONE immediate observation on the existing 1000 ms
// request allowance, then terminal/timeout. The budget itself comes from the shared policy
// (normalizeWaitToolBudget) so the daemon and the stdio proxy cannot drift apart.
async function executeLandingWait(ctmContextClient, args = {}, context = {}) {
  const jobId = typeof args.jobId === 'string' ? args.jobId.trim() : '';
  if (!jobId) throw Object.assign(new Error('jobId is required'), { code: 'jobId_required' });
  const injected = _landingWaitInjection || {};
  const pollMs = Number.isInteger(injected.pollMs) ? injected.pollMs : LANDING_WAIT_POLL_MS;
  const now = typeof injected.now === 'function' ? injected.now : Date.now;
  const sleep = typeof injected.sleep === 'function' ? injected.sleep : _defaultLandingSleep;
  const timeoutMs = normalizeWaitToolBudget('memda_landing_wait', args);
  const session = callerLandingSessionId(args, context);
  const repo = typeof args.repo === 'string' && args.repo ? args.repo : undefined;
  const deadline = now() + timeoutMs;
  let job = null;
  // ONLY a normalized zero gets the one-observation exception. A POSITIVE budget that is
  // already spent before the first loop head (a late timer between deadline creation and here)
  // starts no request at all, so no unbudgeted 1000 ms poll is ever admitted after expiry.
  let initial = timeoutMs === 0;
  for (;;) {
    const remaining = deadline - now();
    if (!initial && remaining <= 0) return { job: job || null, woke_on: 'timeout' };
    let status;
    try {
      status = await ctmContextClient.landingStatus({ repo, session: session || undefined, timeoutMs: remaining > 0 ? Math.min(30000, remaining) : 1000 });
    } catch (err) {
      // A CTM-leg NETWORK failure becomes the typed `ctm_unreachable` the proxy
      // re-issues on; every other failure (an HTTP 500, a parsed refusal) keeps its own shape.
      throw asCtmUnreachable(err);
    }
    initial = false;
    job = landingJobById(status, jobId);
    // A PARKED job is terminal here — it left the queue with an outcome a human has to act
    // on — so the wait WAKES on it instead of polling until the caller's own timeout. A handed-off job is
    // deliberately NOT terminal: the integrator is still working, so the wait keeps following it.
    if (job && TERMINAL_LANDING_STATES.includes(job.state)) return { job, woke_on: 'terminal' };
    if (now() >= deadline) return { job: job || null, woke_on: 'timeout' };
    await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
  }
}

// CTM names a repository by its git COMMON dir (`/x/tools/.git`), whose basename is `.git`; the
// line wants the repository's own name.
function repoDisplayName(repo) {
  if (typeof repo !== 'string' || !repo) return '';
  const base = path.basename(repo);
  return base === '.git' ? path.basename(path.dirname(repo)) : base.replace(/\.git$/, '');
}

// The ONE line memda_context_hint appends for a caller session with a queued job, or null
// when there is nothing to say (no entry, or a terminal state).
function landingHintLine(status, sessionId) {
  if (!status || !sessionId) return null;
  const forSession = status.forSession && typeof status.forSession === 'object' ? status.forSession : {};
  const entry = forSession[sessionId];
  if (!entry || !entry.jobId) return null;
  // A handed-off job is not live queue work on this box — the integrator runs it — so
  // the hint must not tell the caller "do not re-gate or re-merge" over a job that has already left.
  if (TERMINAL_LANDING_STATES.includes(entry.state) || HANDED_OFF_LANDING_STATES.includes(entry.state)) return null;
  const order = status.queue && Array.isArray(status.queue.order) ? status.queue.order : [];
  const index = order.indexOf(entry.jobId);
  const position = Number.isInteger(entry.position) ? entry.position : (index >= 0 ? index + 1 : null);
  const total = Number.isInteger(entry.total) ? entry.total : order.length;
  const repo = repoDisplayName(status.repo);
  const eta = Number.isFinite(entry.eta_s) ? ` · ETA ${Math.round(entry.eta_s / 60)}m` : '';
  return `landing: job ${entry.jobId} #${position} of ${total} in ${repo} · ${entry.state}${eta} · do not re-gate or re-merge`;
}

// The hint's status read, with the hard 300 ms budget. `null` means "no caller session -- do
// not call CTM, do not add a sources.landing key". `{ ok:false, error }` means the read was
// attempted and failed (line omitted, no error surfaces); `{ ok:true, line }` carries the line
// (null when the session simply has no non-terminal job).
async function landingHintForCaller(ctmContextClient, sessionId) {
  if (!sessionId) return null;
  let status;
  try {
    // `cached`: CTM answers from the view its sweep already holds -- a preflight must never start
    // the `land status` child (a radar probe is N merge-trees).
    status = await ctmContextClient.landingStatus({ session: sessionId, cached: true, timeoutMs: LANDING_HINT_BUDGET_MS });
  } catch (err) {
    // HANDLE: a timeout/refusal/unreachable CTM omits the line and reports the failure -- the hint
    // itself never fails because of the landing probe.
    return { ok: false, error: (err && err.code) || 'ctm_unreachable' };
  }
  if (!status || status.ok === false) {
    const error = status && typeof status.error === 'string'
      ? status.error
      : (status && status.error && status.error.code) || 'ctm_unreachable';
    // A caller CTM does not know as a session (e.g. a Codex thread id, or a non-CTM harness) simply
    // has no landing state: same as "no job", so the hint stays byte-identical.
    if (error === 'session_unknown') return null;
    return { ok: false, error };
  }
  return { ok: true, line: landingHintLine(status, sessionId) };
}

// --- The owner-directed merge tool ----------------------------------------------------

// This tool is declared HERE, not in mcp-contract.js, because that file is at its file-size freeze
// (1156 lines — packages/agent/lint/file-size-baseline.json; frozen files only shrink) and this module is
// already the landing family's home. mcp-contract.js spreads these three tables on the SAME lines as
// the program / session-ask / memory families, so the frozen file does not grow by a line.
const TOOLS = Object.freeze([
  {
    name: 'memda_landing_owner_merge',
    description: 'Merge the caller session\'s committed branch into the landing target NOW, without the gate — only when the session owner ordered it in this session. Pass the owner\'s exact words as quote; CTM checks they are the owner\'s own typed words (never a relayed message, ask or lane message) and refuses otherwise. Records a receipt, settles the branch\'s queued job and starts a post-merge check. Conflicts are refused with the file list: merge the target into your branch, then call again. Before anything moves, the merged tree\'s derived pins are checked: stale derived files are regenerated from .ctm.json landing.refresh, and a red ratchet (test-file-count, test-reach, oss-isolation, broker manifest, closure, docs INDEX) refuses with error derived_pins_red and per-check reds rows; nothing moved.',
    inputSchema: {
      type: 'object',
      // A write tool: closed to exactly the arguments it consumes, so a caller learns its mistake
      // here (and from the tool's own typed `unknown_argument` refusal) instead of having the
      // argument silently dropped.
      additionalProperties: false,
      properties: {
        quote: { type: 'string', description: 'The owner\'s exact words, verbatim, as typed in this session (e.g. "just merge!"). CTM finds them as a HUMAN row of this session\'s own transcript, refuses if any programmatic submission carries them, and requires a merge verb ("go ahead" alone is not enough).' },
        branch: { type: 'string', description: 'A local branch to merge instead of the worktree\'s checked-out branch. Allowed only when the quote names it.' },
        // The ONLY environment a caller may
        // hand the merge child. CTM enforces this allowlist and refuses anything else by name
        // (400 land_env_invalid): `LAND_*` names (^LAND_[A-Z0-9_]{1,64}$) with string values drawn
        // from [A-Za-z0-9_.:,=/-] (≤ 256 chars). Nothing else enters the child's environment.
        land_env: {
          type: 'object',
          description: 'Environment for the merge child, for landing flags only: keys must match ^LAND_[A-Z0-9_]{1,64}$ and values must be strings of [A-Za-z0-9_.:,=/-] (max 256 chars). CTM refuses any other key or value with 400 land_env_invalid, naming it; e.g. {"LAND_MERGE_PIN_CHECK":"0"}.',
          additionalProperties: { type: 'string' },
        },
      },
      required: ['quote'],
    },
  },
]);

// A direct merge into the landing target is a write and is NOT idempotent (each call moves the
// target); it runs without the gate, so it is marked destructive.
const ANNOTATIONS = Object.freeze({
  memda_landing_owner_merge: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
});

const OUTPUT_SCHEMAS = Object.freeze({
  memda_landing_owner_merge: { type: 'object', additionalProperties: true },
});

module.exports = {
  TERMINAL_LANDING_STATES, HANDED_OFF_LANDING_STATES, LANDING_HINT_BUDGET_MS, LANDING_WAIT_POLL_MS, LANDING_WAIT_MAX_MS,
  callerLandingSessionId, executeLandingStatus, executeLandingSubmit, executeLandingConflicts,
  // The bounded view's pieces.
  LANDING_STATUS_MAX_CHARS, LANDING_STATUS_DEFAULT_LIMIT, LANDING_STATUS_MAX_LIMIT,
  fetchLandingStatusRaw, projectLandingStatus, projectLandingJob,
  executeLandingWait, landingHintLine, landingHintForCaller, repoDisplayName, _setLandingWaitInjectionForTests,
  executeLandingOwnerMerge, TOOLS, ANNOTATIONS, OUTPUT_SCHEMAS,
};
