'use strict';

// The CTM side of
// the landing queue is a PURE VIEW over the `land` CLI's own `--json` payload. Nothing here reads a
// file, spawns a process, or talks to the network: the CLI is the single source of truth,
// the server only reshapes what `land status --json [--radar-for a,b]` printed.
//
// Two shapes live here:
//
//   landingForSession(statusPayload, { sessionId, branch, sessionsByBranch })
//     -> the per-session `workspaceTracking.landing` object, or `null` when the repository
//        has nothing to say about this branch at all.
//        { jobId, state, position, total, eta_s, eta_p90_s, trainsAhead, conflictPreview,
//          radar: { max, with: [...] } }
//        `conflictPreview` is `null` or `{ paths }` — "this job will not merge as it stands,
//        merge <target> now", read straight off the job record the CLI wrote.
//
//   landingStatusForRepo(statusPayload, sessions)
//     -> the `GET /api/landing/status` body: { queue, runner, jobs, radar, forSession }
//
// Reading rules, stated once so the CLI and the view cannot drift:
//   * `queue.order` is the priority-sorted list of non-terminal job ids — the only position
//     authority (in_progress first, then priority descending, then arrival; the CLI sorts it).
//   * `jobs[]` is chronological (newest last), so "newest" is a comparison, never an array index.
//   * A TERMINAL job is only worth showing for 2 h (the session has moved on long before that).
//   * `radar.pairs` only exists when the caller probed with `--radar-for`; without it the radar is
//     a cache-only summary and there is no per-branch pair data to join.
//   * `unknown` is NOT a level: a pair this sweep did not look at never produces a claim.

// `parked_conflict` joins the
// terminal set here too — a job that left the queue as parked is a FINISHED record for the chip's
// echo window, never an active one (its park has its own attention, `landing:parked_conflict`).
//
// The literal that used to
// sit here is DELETED. The canonical vocabulary is `lib/landing/queue/init/01.js`, reached through the
// queue facade, so this view cannot drift out of step with the writer again. CHECKED, not assumed: this
// module is OUTSIDE the queue module's own load graph (`require.resolve('../lib/landing/ctm-view')` is
// not in `require.cache` after `require('./queue')`), so the edge is an import rather than a cycle —
// which is what makes the copy unnecessary here but NOT in `queue-read-models.js`.
const { TERMINAL_STATES, isHandedOff } = require('./queue');
// The echo of a finished job lasts two hours.
const TERMINAL_WINDOW_MS = 2 * 60 * 60 * 1000;
const LEVELS = Object.freeze(['L0', 'L1', 'L1*', 'L2', 'L3']);
// The `with` list is about pairs a reader must actually look at: L1 (a shared changed file) and up.
const L1_RANK = LEVELS.indexOf('L1');

function levelRank(level) {
  if (level === 'unknown') return -1;
  const index = LEVELS.indexOf(level);
  return index === -1 ? 0 : index;
}

function nowMsOf(options) {
  const value = options && options.now;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  return Date.now();
}

// Tolerant readers: a payload the CLI wrote is trusted, but a partial/older one must degrade to
// "nothing to say" rather than throw inside a broadcast.
function readStatus(statusPayload) {
  const payload = statusPayload && typeof statusPayload === 'object' ? statusPayload : {};
  const rawQueue = payload.queue && typeof payload.queue === 'object' ? payload.queue : {};
  const order = Array.isArray(rawQueue.order)
    ? rawQueue.order.filter((id) => typeof id === 'string' && id)
    : [];
  const jobs = Array.isArray(payload.jobs) ? payload.jobs.filter((job) => job && typeof job === 'object') : [];
  const radar = payload.radar && typeof payload.radar === 'object' ? payload.radar : {};
  const pairs = Array.isArray(radar.pairs) ? radar.pairs.filter((pair) => pair && typeof pair === 'object') : [];
  return {
    target: typeof payload.target === 'string' && payload.target ? payload.target : null,
    runner: payload.runner && typeof payload.runner === 'object' ? payload.runner : null,
    order,
    jobs,
    pairs,
  };
}

// The last timestamp a job ever recorded, as epoch ms — the only ordering key that survives the
// CLI's 50-job window. An unparseable/absent timestamps object sorts last (never ahead of a dated
// job), which is exactly the degradation a job file torn mid-write deserves.
function jobTimeMs(job) {
  // A PARK dates itself `job.parked.at` (`queue-holds.js#parkConflictHold`), NOT in
  // `timestamps` — and a park is usually the last transition of a job that queued for a long time, so
  // without this branch a job parked seconds ago would be dated from its submit and fall outside the
  // echo window above. Same reading rule as `statusJobTimeMs` in `queue-read-models.js`.
  const parked = job && job.parked && typeof job.parked.at === 'string' ? Date.parse(job.parked.at) : NaN;
  if (Number.isFinite(parked)) return parked;
  const timestamps = job && job.timestamps && typeof job.timestamps === 'object' ? job.timestamps : {};
  for (const key of ['landed', 'canceled', 'gated', 'started', 'queued']) {
    const parsed = Date.parse(timestamps[key]);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function newerJob(candidate, current) {
  if (!current) return candidate;
  const left = jobTimeMs(candidate);
  const right = jobTimeMs(current);
  if (left === null) return right === null ? current : current;
  if (right === null) return candidate;
  if (left !== right) return left > right ? candidate : current;
  return String(candidate.id || '') >= String(current.id || '') ? candidate : current;
}

// The job this session should see. A job still in the queue (queued/in_progress) wins
// outright; a finished one is echoed for TERMINAL_WINDOW_MS; a HANDED-OFF one is echoed with no
// window, because its outcome is pending rather than decided. "The session's branch" is
// the qualification for ALL THREE — a landing on someone else's branch is not this session's news.
function pickJob(jobs, branch, nowMs) {
  let active = null;
  let recent = null;
  for (const job of jobs) {
    if (job.branch !== branch) continue;
    // A HANDED-OFF job is never this session's ACTIVE work — no runner on this box is
    // gating it, the integrator is — so it must not shadow a genuinely queued job the way `active` did.
    // It is not finished either: its outcome is still pending elsewhere, and this echo slot exists precisely so the
    // session can still see where its work went. So it takes the echo slot, WITHOUT the finished-job
    // window (`TERMINAL_WINDOW_MS`): a forwarded job's own last transition is `started`, and a long gate
    // would otherwise hide the hand-off the moment it happened — the gap this echo slot closes.
    // The sweep's read model now reports a mirror job whose work is HELD on the
    // integrator as top-level `state: 'held'` (`queue-read-models.js#remoteHoldDetail`). It is still a
    // HANDED-OFF job — no runner on this box is gating it — so it keeps the echo slot here rather than
    // being mistaken for this session's live queue work. The raw record, not the derived state word, is
    // the test, so `state: 'held'` cannot fall through to `active`.
    if (isHandedOff(job) || (job.forwarded && job.forwarded.remoteHold)) {
      recent = newerJob(job, recent);
      continue;
    }
    if (TERMINAL_STATES.includes(job.state)) {
      const at = jobTimeMs(job);
      if (at === null || nowMs - at > TERMINAL_WINDOW_MS) continue;
      recent = newerJob(job, recent);
      continue;
    }
    active = newerJob(job, active);
  }
  return active || recent;
}

function sessionIdsFor(sessionsByBranch, branch) {
  const entry = sessionsByBranch && typeof sessionsByBranch === 'object' ? sessionsByBranch[branch] : null;
  if (!Array.isArray(entry)) return [];
  return entry.filter((id) => typeof id === 'string' && id);
}

// `conflictPreview` is either `null` or `{ base, paths, checkedAt }`. The chip
// only ever needs the paths, and a record torn mid-write (or written by an older CLI) degrades to
// `null` rather than throwing inside a broadcast — the same tolerant-reader rule as `readStatus`.
function readConflictPreview(job) {
  const preview = job && job.conflictPreview;
  if (!preview || typeof preview !== 'object') return null;
  const paths = Array.isArray(preview.paths) ? preview.paths.filter((file) => typeof file === 'string' && file) : [];
  return paths.length ? { paths } : null;
}

// `batch` is either `null` or `{ id, members, attempt, index }`. The view
// carries it through for a reader that wants it, degrading to `null` for a record torn mid-write or
// written by an older CLI — the same tolerant-reader rule as `readConflictPreview`.
function readBatch(job) {
  const batch = job && job.batch;
  if (!batch || typeof batch !== 'object' || typeof batch.id !== 'string') return null;
  const members = Array.isArray(batch.members) ? batch.members.filter((id) => typeof id === 'string' && id) : [];
  return {
    id: batch.id,
    members,
    attempt: Number.isInteger(batch.attempt) ? batch.attempt : null,
    index: Number.isInteger(batch.index) ? batch.index : null,
  };
}

// `gateExecution` is either `null`
// or the ACTIVE gate invocation `{ id, state, startedAt, finishedAt, logPath, trainId }` the gate
// published on the job before it spawned — degrading to `null` for a record torn mid-write or
// written by an older CLI, the same tolerant-reader rule as `readConflictPreview`.
function readGateExecution(job) {
  const execution = job && job.gateExecution;
  if (!execution || typeof execution !== 'object' || typeof execution.id !== 'string' || !execution.id) return null;
  const time = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  const text = (value) => (typeof value === 'string' && value ? value : null);
  return {
    id: execution.id,
    state: text(execution.state),
    startedAt: time(execution.startedAt),
    finishedAt: time(execution.finishedAt),
    logPath: text(execution.logPath),
    trainId: text(execution.trainId),
  };
}

function higherLevel(left, right) {
  if (left === null || left === undefined) return right === null || right === undefined ? null : right;
  if (right === null || right === undefined) return left;
  return levelRank(right) > levelRank(left) ? right : left;
}

/**
 * The per-session view. `sessionId` is the CALLER's CTM session id (excluded from `with`);
 * `sessionsByBranch` maps a branch name to the CTM session ids currently on it, so a pair between
 * two branches becomes a pair between two sessions - which is what the chip renders.
 */
function landingForSession(statusPayload, options = {}) {
  const status = readStatus(statusPayload);
  const sessionId = options.sessionId === undefined || options.sessionId === null ? null : String(options.sessionId);
  const branch = typeof options.branch === 'string' && options.branch ? options.branch : null;
  const sessionsByBranch = options.sessionsByBranch && typeof options.sessionsByBranch === 'object'
    ? options.sessionsByBranch
    : {};
  if (!branch) return null;

  const job = pickJob(status.jobs, branch, nowMsOf(options));

  const with_ = [];
  let max = null;
  let conflicts = 0;
  for (const pair of status.pairs) {
    const other = pair.a === branch ? pair.b : (pair.b === branch ? pair.a : null);
    if (other === null || other === branch || typeof other !== 'string') continue;
    const rank = levelRank(pair.level);
    // `unknown` (rank -1) is "this sweep did not look", never a claim about the pair.
    if (rank < 0) continue;
    const isTarget = status.target !== null && other === status.target;
    if (rank >= L1_RANK) {
      conflicts += 1;
      for (const id of sessionIdsFor(sessionsByBranch, other)) {
        if (sessionId !== null && id === sessionId) continue;
        with_.push({ session: id, branch: other, level: pair.level });
      }
    }
    // "max over those pairs and the target pair": the target pair counts at ANY level, because
    // "my branch has not moved relative to main" is itself the answer to the chip's question.
    if (isTarget) max = higherLevel(max, pair.level);
  }
  for (const entry of with_) max = higherLevel(max, entry.level);

  with_.sort((left, right) => (levelRank(right.level) - levelRank(left.level))
    || left.branch.localeCompare(right.branch)
    || left.session.localeCompare(right.session));

  const hasJobs = status.jobs.length > 0;
  const hasQueue = status.order.length > 0;
  // "the repo has nothing to say": no jobs, no queue, and no pair involving this branch at L1+.
  if (!hasJobs && !hasQueue && conflicts === 0) return null;

  const index = job ? status.order.indexOf(job.id) : -1;
  return {
    jobId: job ? job.id : null,
    state: job ? job.state : null,
    position: index === -1 ? null : index + 1,
    total: status.order.length,
    eta_s: job && Number.isFinite(job.eta_s) ? job.eta_s : null,
    // The p90 of the same train
    // samples and the count of trains ahead of this job, carried through for the row's tooltip — the
    // row itself shows the placeholder queue position, never a single point estimate.
    eta_p90_s: job && Number.isFinite(job.eta_p90_s) ? job.eta_p90_s : null,
    trainsAhead: job && Number.isInteger(job.trains_ahead) ? job.trains_ahead : null,
    conflictPreview: readConflictPreview(job),
    // The batch this job is being gated in, for a reader that wants it. No UI here.
    batch: readBatch(job),
    // The active gate invocation, `null` for a job no gate has run for.
    gateExecution: readGateExecution(job),
    radar: { max, with: with_ },
  };
}

/**
 * The `GET /api/landing/status` body: the repository's own read model, plus a
 * `forSession` map so one request answers both "what is this repo's queue" and "what does MY
 * session see". A session with nothing to show is simply absent from the map.
 */
function landingStatusForRepo(statusPayload, sessions, options = {}) {
  const status = readStatus(statusPayload);
  const list = (Array.isArray(sessions) ? sessions : [])
    .filter((session) => session && session.id !== undefined && session.id !== null)
    .map((session) => ({ id: String(session.id), branch: typeof session.branch === 'string' ? session.branch : null }));

  const sessionsByBranch = {};
  for (const session of list) {
    if (!session.branch) continue;
    if (!sessionsByBranch[session.branch]) sessionsByBranch[session.branch] = [];
    sessionsByBranch[session.branch].push(session.id);
  }

  const forSession = {};
  for (const session of list) {
    const view = landingForSession(statusPayload, {
      sessionId: session.id,
      branch: session.branch,
      sessionsByBranch,
      now: options.now,
    });
    if (view) forSession[session.id] = view;
  }

  return {
    queue: { depth: status.order.length, order: status.order.slice() },
    runner: status.runner,
    jobs: status.jobs,
    radar: statusPayload && typeof statusPayload === 'object' && statusPayload.radar
      ? statusPayload.radar
      : { max: null, atLeastL2: null, unknown: null },
    forSession,
  };
}

module.exports = {
  TERMINAL_STATES,
  TERMINAL_WINDOW_MS,
  LEVELS,
  levelRank,
  readGateExecution,
  landingForSession,
  landingStatusForRepo,
};
