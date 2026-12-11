'use strict';

// The TWO lane-trial inputs
// `lib/program/escalation.js#escalationTrigger` gained — the settled diff reviews of a lane (T4: two
// newest both `request_changes`) and the terminal-red landing jobs of a lane (T5: a landed job that a
// `isTerminalEscalation` fix request names as its culprit).
//
// ONLY ARM-B LANES GET NON-EMPTY INPUTS: a lane is read through the lane-trial store's own
// `readEnrollment`, and anything but `arm === 'B'` (arm A, or not enrolled at all) answers the EMPTY
// inputs, so an arm-A lane can never be escalated by T4/T5 — the trial measures arm B, it does not
// change arm A.
//
// PURE APART FROM THE INJECTED READS. The two store reads (`readEnrollment`, `listCheckpointReviews`)
// take the caller's already-open core handle (`deps.db`), exactly as lib/lane-trial/store.js documents.
// The fix-request read is INJECTED (`deps.readFixRequests`, an async reader over `deps.landingRoot`) and
// the terminal predicate is injected (`deps.isTerminalEscalation`) — never a sync fs call on the serving
// thread (bin/main-thread-lint.js) — with the real lib/landing/fix-request.js readers as defaults so the
// production report/watchdog paths only need to hand over a landing root.
//
// (v30) ADDS the no-progress input (T7) for a
// `reviewPolicy:'final'` lane: {@link noProgressInputOf} gathers the progress events, the
// exclusions and the lane's provider-call times, then hands them to the PURE
// lib/lane-review/no-progress.js#noProgressVerdict. It fails CLOSED: no git seam, no read pool
// or any read fault answers `null`, which the trigger reads as "no T7".
//
// ANY READ FAILURE IS THE EMPTY ANSWER, REPORTED. A torn fix-request directory, an unreadable core
// handle or a throwing reader must never take a report boundary down: the escalation simply sees no
// trial evidence and falls back to T1/T2/T3's verdict.

const { readEnrollment, listCheckpointReviews } = require('./store');
const fixRequest = require('../landing/fix-request');
// A `reviewPolicy:'final'` lane's OWN inputs — the settled final reviews
// (T4) and, since v30, the no-progress verdict (T7). All reads go through the caller's core handle;
// only the marker and HEAD need a path, and both use the sanctioned async readers.
const { listFinalReviews } = require('../lane-review/store');
const { isFinalPolicy, slotsFor } = require('../lane-review/constants');
const { readSessionsCallTimes } = require('../program/program-spend');
const { getLane } = require('../program/store-read');
const { readLaneMarker } = require('../program/lane-marker');
// The PURE verdict and
// its window flag, so this reader only GATHERS facts and never re-spells the rule.
const { noProgressVerdict } = require('../lane-review/no-progress');
const { noProgressActiveMinutes } = require('../lane-review/final-review-flag');
// The canonical landing state
// vocabulary, IMPORTED through the queue facade — `bin/landing-state-vocab-lint.js` fails any other
// file that re-spells it (this reader carried a local copy before v30). A job in any OTHER state is
// still running, so E3's exclusion is OPEN while a landing job has not settled.
const { TERMINAL_STATES: TERMINAL_JOB_STATES } = require('../landing/queue');

// The recursive descendant walk of the lane lead (P3): every `worker_sessions` row
// whose `parent_ctm_session_id` chain reaches the lead, at ANY depth.
const DESCENDANT_SQL = `WITH RECURSIVE tree (ctm_session_id) AS (
    SELECT ctm_session_id FROM worker_sessions WHERE parent_ctm_session_id = ?
    UNION
    SELECT w.ctm_session_id FROM worker_sessions w JOIN tree t ON w.parent_ctm_session_id = t.ctm_session_id
  )
  SELECT w.ctm_session_id, w.parent_ctm_session_id, w.terminal_at, w.terminal_status, w.launch_json
    FROM worker_sessions w JOIN tree t ON t.ctm_session_id = w.ctm_session_id`;

/** The empty answer — no reviews, no terminal-red jobs. */
function emptyInputs() {
  return { checkpointReviews: [], terminalRedJobIds: new Set() };
}

/** A trimmed, non-empty string, or '' (a lane marker field is only real when it carries one). */
function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? String(value).trim() : '';
}

/**
 * The two lane-trial escalation inputs for one lane, non-empty ONLY for an arm-B lane.
 *
 * @param {{ticketId?:string, landingJobs?:Array}} input `landingJobs` are the lane's landing job records
 *   (the same list `escalationTrigger` reads; a job's `id` is what T5 matches against `terminalRedJobIds`).
 * @param {{db?:object, landingRoot?:string, readFixRequests?:Function, isTerminalEscalation?:Function}} deps
 *   `db` is the caller's open core handle; `readFixRequests(root)` is lib/landing/fix-request.js's reader
 *   (or an injected stub); `isTerminalEscalation(record)` is the ONE terminal predicate.
 * @returns {Promise<{checkpointReviews:Array, terminalRedJobIds:Set<string>, noProgress?:object|null}>}
 *   an arm-B/non-final lane answers exactly the two base keys; a final lane adds `noProgress` (T7).
 */
async function trialEscalationInputs({ ticketId, landingJobs } = {}, deps = {}) {
  try {
    const enrollment = readEnrollment(deps.db, ticketId);
    // Arm B is measured by the trial's own reviews — its answer is byte-for-byte the base one
    // (exactly two keys), so nothing the later package added can touch an arm-B lane.
    if (enrollment && enrollment.arm === 'B') {
      const checkpointReviews = listCheckpointReviews(deps.db, ticketId)
        .filter((row) => row.kind === 'diff' && row.state !== 'requested');
      const terminalRedJobIds = await terminalRedJobIdsOf(deps);
      return { checkpointReviews, terminalRedJobIds };
    }
    // A `reviewPolicy:'final'` lane adds its settled final reviews (T4), its
    // terminal-red jobs (T5) and its no-progress verdict (T7). Any other lane (arm A, no enrollment, no
    // marker, a non-final marker) is the SAME two-key empty answer as before — T7 can never fire for it.
    // `landingJobs` (E3's input) travels as an explicit ARGUMENT: it is per-boundary DATA the caller
    // collected, not an injected seam, so it is threaded through rather than parked on `deps` — where a
    // production caller that never sets it would silently leave E3 dead.
    const final = await finalPolicyInputs(ticketId, deps, landingJobs);
    return final || emptyInputs();
  } catch (error) {
    // REPORT: a read fault leaves the boundary with no trial evidence; the escalation's T1/T2/T3 verdict
    // is unaffected and the next boundary re-derives it (the same disposition the store's guardedRead keeps).
    console.error('[lane-trial-escalation] escalation inputs read failed:', (error && error.message) || error);
    return emptyInputs();
  }
}

/** The lane's worktree path (its placement), or '' — the SAME reader lib/lane-review/final-review.js uses. */
function laneCwd(lane) {
  return lane && lane.placement && lane.placement.workspace && lane.placement.workspace.path
    ? String(lane.placement.workspace.path) : '';
}

/** ms since epoch from an injected `now` (a Date, an ISO string, or a fn), else the wall clock. */
function msOf(now) {
  const value = typeof now === 'function' ? now() : new Date();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? Date.now() : date.getTime();
}

/**
 * The boundary inputs a `reviewPolicy:'final'` lane gets — its settled
 * final reviews (T4), its terminal-red jobs (T5) and, since v30, its no-progress verdict (T7). Returns
 * null — the caller then answers with the base two-key shape — for anything that is NOT a final-policy
 * lane: no lane row, no recorded worktree, no marker, or a marker whose `reviewPolicy` is neither
 * `'final'` nor `'final2'`.
 *
 * The level keys: a lane whose marker carries a `reviewLevel` — whether or
 * not its policy is final — also gets `reviewLevel` (and `raisedBy` when present) so the trigger can
 * fire T8 (`scenario_raised_protected`).
 *
 * @param {Array} [landingJobs] the lane's landing-job records, threaded through to T7's E3 exclusion
 *   exactly as the caller handed them to `trialEscalationInputs` (an argument, never a `deps` key).
 * @returns {Promise<{checkpointReviews:Array, terminalRedJobIds:Set<string>, noProgress?:object|null,
 *   reviewLevel?:string, raisedFrom?:string, raisedBy?:string[]}|null>}
 */
async function finalPolicyInputs(ticketId, deps = {}, landingJobs = []) {
  const lane = getLane(deps.db, ticketId);
  if (!lane) return null;
  const cwd = laneCwd(lane);
  if (!cwd) return null;
  const readMarker = typeof deps.readLaneMarker === 'function' ? deps.readLaneMarker : readLaneMarker;
  const marker = await readMarker(cwd);
  if (!marker) return null;
  const policy = String(marker.reviewPolicy || '');
  const final = isFinalPolicy(policy);
  // A lane whose marker
  // carries a `reviewLevel` is ALSO handed its level (and the raising paths) so the trigger can fire
  // T8 at settle — keyed on `reviewLevel`, NOT on the policy, because a lane RAISED to L3 writes
  // `reviewPolicy:'final'` while a lane CREATED L3 carries `reviewPolicy:'none'` (levelToPolicy). Both
  // must reach T8. A marker with neither a final policy nor a level is the SAME two-key empty answer as
  // before (any fixture from before the level keys).
  const level = nonEmptyString(marker.reviewLevel);
  if (!final && !level) return null;
  // `raisedFrom` rides along: T8 fires only for a lane RAISED to L3, so the trigger
  // needs this key — a lane CREATED at L3 carries no `raisedFrom` and must not be switched by T8.
  const raisedFrom = nonEmptyString(marker.raisedFrom);
  const levelKeys = level
    ? {
      reviewLevel: level,
      ...(raisedFrom ? { raisedFrom } : {}),
      ...(Array.isArray(marker.raisedBy) ? { raisedBy: marker.raisedBy.map((p) => String(p)) } : {}),
    }
    : {};
  // A NON-final lane that carries a level gets the two-key shape its callers expect, plus the level keys
  // ONLY: T4/T5/T7 read a final lane's reviews, reds and progress, and must not be reached for it.
  if (!final) return { checkpointReviews: [], terminalRedJobIds: new Set(), ...levelKeys };

  // T4: the lane's SETTLED final reviews, newest first (listFinalReviews orders by requested_at,
  // round). The pure trigger reads only id/state/verdict — an `invalid` row is not a round (it is
  // filtered out here), so it neither counts toward nor breaks the streak. For a 'final2' lane the rows
  // are first COLLAPSED to one verdict per head (`collapseFinalReviewsByHead`) so one round where both
  // reviewers reject counts as ONE request_changes, not two.
  const listReviews = typeof deps.listFinalReviews === 'function' ? deps.listFinalReviews : listFinalReviews;
  const checkpointReviews = collapseFinalReviewsByHead(
    listReviews(deps.db, ticketId).filter((row) => row.state === 'done'), policy,
  );
  // T5: unchanged — the very same terminal-red fix requests the base path reads.
  const terminalRedJobIds = await terminalRedJobIdsOf(deps);
  // T7: the no-progress verdict, gathered fresh (never cached across boundaries); `null` when
  // it cannot be read, which the trigger reads as "no T7".
  const noProgress = await noProgressInputOf(lane, ticketId, cwd, deps, landingJobs);
  return { checkpointReviews, terminalRedJobIds, noProgress, ...levelKeys };
}

/** Read through `fn`, answering `fallback` when the table is simply absent; every other fault throws. */
function safeRead(fn, fallback) {
  try {
    return fn();
  } catch (error) {
    // expected: a handle without the table (a bare test handle, a pre-boot read) reads as empty rather
    // than throwing — the tables are created by the boot catalog / the first owner write. Any OTHER
    // fault is real and propagates to the caller's fail-closed catch.
    if (error && /no such table/i.test(String(error.message || ''))) return fallback;
    throw error;
  }
}

/** ms since epoch from an ISO string / a number, or null when unreadable. PURE. */
function msOfValue(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/** The `launch_json.workerProfile` of a worker row, or '' — a malformed/missing JSON is not a reviewer. */
function workerProfileOf(launchJson) {
  if (launchJson === null || launchJson === undefined) return '';
  try {
    const parsed = typeof launchJson === 'string' ? JSON.parse(launchJson) : launchJson;
    return parsed && typeof parsed === 'object' && parsed.workerProfile ? String(parsed.workerProfile) : '';
  } catch {
    // expected: a torn/absent launch_json is not a reviewer profile — the caller treats '' as non-review
    return '';
  }
}

/**
 * Every `worker_sessions` row that DESCENDS from the lane lead (recursively, at any depth), normalised.
 * A missing table yields [] (no descendants); any other read fault throws. @returns {Array<object>}
 */
function descendantRowsOf(lane, deps = {}) {
  const lead = lane && lane.ctmSessionId ? String(lane.ctmSessionId) : '';
  if (!lead || !deps.db || typeof deps.db.prepare !== 'function') return [];
  const rows = safeRead(() => deps.db.prepare(DESCENDANT_SQL).all(lead), []);
  return rows.map((row) => ({
    id: row.ctm_session_id == null ? '' : String(row.ctm_session_id),
    parent: row.parent_ctm_session_id == null ? '' : String(row.parent_ctm_session_id),
    terminalAt: row.terminal_at == null ? null : String(row.terminal_at),
    terminalStatus: row.terminal_status == null ? null : String(row.terminal_status),
    profile: workerProfileOf(row.launch_json),
  })).filter((row) => row.id);
}

/**
 * The session set: the lane lead PLUS every non-reviewer descendant (recursively), the sessions
 * whose provider calls make a minute ACTIVE. A caller may inject its own reader (`deps.listLaneSessionIds`).
 * @returns {Array<string>}
 */
function defaultLaneSessionIds(lane, deps = {}) {
  const lead = lane && lane.ctmSessionId ? String(lane.ctmSessionId) : '';
  const ids = lead ? [lead] : [];
  for (const row of descendantRowsOf(lane, deps)) {
    if (row.profile === 'review') continue; // A reviewer's calls are not the lane's progress
    ids.push(row.id);
  }
  return ids;
}

/** P1: the lane worktree HEAD's committer time (ms), through the injected git seam. Throws when
 * git is unwired or the read fails — a fail-closed "no T7". */
async function headCommitterMs(cwd, git) {
  const result = await git(cwd, ['log', '-1', '--format=%ct', 'HEAD']);
  const seconds = result && result.ok === true ? Number(String(result.stdout || '').trim()) : NaN;
  if (!Number.isFinite(seconds)) {
    throw Object.assign(new Error('lane HEAD committer time unreadable'), { code: 'GIT_HEAD_UNREADABLE' });
  }
  return seconds * 1000;
}

/** The max progress instant over P0..P4 (ms). P1 (HEAD) throws when unreadable. */
async function progressAtMsOf(lane, cwd, git, reviews, descendants) {
  const times = [];
  const push = (ms) => { if (Number.isFinite(ms)) times.push(ms); };
  push(msOfValue(lane.createdAt));                                     // P0 lane create
  push(await headCommitterMs(cwd, git));                               // P1 lane-branch HEAD
  for (const row of reviews) {
    if (String(row.state || '') === 'done') push(msOfValue(row.settledAt)); // P2 settled final reviews
  }
  for (const row of descendants) {                                     // P3 non-reviewer worker finishes
    if (row.profile === 'review') continue;
    const status = String(row.terminalStatus || '');
    if (status !== 'report_ready' && status !== 'exited') continue;
    push(msOfValue(row.terminalAt));
  }
  push(msOfValue(lane.modelChoice && lane.modelChoice.at));             // P4 lead model change
  return times.length ? Math.max(...times) : 0;
}

/** E2: a `waiting` report on `em`/`owner`, from its `at` to the NEXT report's `at` (open if newest). */
function waitingReportExclusions(db, ticketId) {
  // `latestReports` is NEWEST FIRST, so the chronologically next report is the PREVIOUS array element.
  const reports = safeRead(() => getLaneReports(db, ticketId), []);
  const exclusions = [];
  for (let i = 0; i < reports.length; i += 1) {
    const row = reports[i];
    if (!row || String(row.state || '') !== 'waiting') continue;
    const kind = row.waitingOn && row.waitingOn.kind ? String(row.waitingOn.kind) : '';
    if (kind !== 'em' && kind !== 'owner') continue;
    const fromMs = msOfValue(row.at);
    if (!Number.isFinite(fromMs)) continue;
    const newer = i > 0 ? reports[i - 1] : null;
    exclusions.push({ kind: `waiting_${kind}`, fromMs, toMs: newer ? msOfValue(newer.at) : null });
  }
  return exclusions;
}

/** The lane's reports, newest first, or [] — the reader is resolved lazily so this leaf stays light. */
function getLaneReports(db, ticketId) {
  const { latestReports } = require('../program/store-read');
  return latestReports(db, ticketId, 1000) || [];
}

/** E1: an EM/owner question of the ticket — `asked_at → settled_at`, open while unsettled. */
function questionExclusions(db, ticketId) {
  const rows = safeRead(() => {
    const { listLaneQuestions } = require('../storage/program-store');
    return listLaneQuestions(db, { ticketId }) || [];
  }, []);
  return rows.map((row) => ({
    kind: 'em_question',
    fromMs: msOfValue(row.askedAt),
    toMs: msOfValue(row.settledAt),
  })).filter((exclusion) => Number.isFinite(exclusion.fromMs));
}

/** E3: each landing job — its own queued → terminal timestamps, open while non-terminal. */
function landingJobExclusions(landingJobs) {
  const exclusions = [];
  for (const job of Array.isArray(landingJobs) ? landingJobs : []) {
    const timestamps = job && job.timestamps && typeof job.timestamps === 'object' ? job.timestamps : {};
    const fromMs = msOfValue(timestamps.queued != null ? timestamps.queued
      : (timestamps.gated != null ? timestamps.gated : timestamps.started));
    if (!Number.isFinite(fromMs)) continue;
    const state = String((job && job.state) || '');
    const terminal = TERMINAL_JOB_STATES.includes(state);
    const stamped = terminal ? msOfValue(timestamps[state] != null ? timestamps[state] : timestamps.landed) : null;
    exclusions.push({ kind: 'landing_job', fromMs, toMs: terminal ? (Number.isFinite(stamped) ? stamped : fromMs) : null });
  }
  return exclusions;
}

/**
 * E4: a usage-limit episode holding the lane lead. The LIVE episodes come from the configured service
 * (`currentUsageLimitService().list()`, machine-wide) and are open (`at → null`). A CLOSED episode
 * leaves no durable record to read (lib/program/usage-limit-owner.js deletes its settings receipt on a
 * successful close), so only live episodes become exclusions.
 *
 * Reading only the live episodes is safe, but NOT for the direction it may look like: an exclusion
 * REMOVES minutes, so excluding FEWER can only count MORE active minutes and make T7 fire EARLIER,
 * never later. The real reason E4 is sound is independent of the exclusion list — a lead held by a
 * usage limit makes NO provider calls, so the episode contributes zero active minutes on its own. The
 * exclusion is belt-and-braces for calls made in the moments around the episode, not the load-bearing
 * guard against a false takeover.
 */
function usageLimitExclusions(lane, deps = {}) {
  const lead = lane && lane.ctmSessionId ? String(lane.ctmSessionId) : '';
  if (!lead) return [];
  const service = typeof deps.usageLimitService === 'function' ? deps.usageLimitService() : deps.usageLimitService;
  const resolved = service || require('../usage-limit/current-service').currentUsageLimitService();
  if (!resolved || typeof resolved.list !== 'function') return [];
  const episodes = safeRead(() => resolved.list(), []);
  const exclusions = [];
  for (const episode of Array.isArray(episodes) ? episodes : []) {
    const sessions = Array.isArray(episode && episode.sessions) ? episode.sessions : [];
    if (!sessions.some((one) => one && String(one.ctmSessionId) === lead)) continue;
    exclusions.push({ kind: 'usage_limit', fromMs: msOfValue(episode.at) || 0, toMs: null });
  }
  return exclusions;
}

/** E5: a final review — `requested_at → settled_at`, open while `state === 'requested'`. */
function reviewExclusions(reviews) {
  return (Array.isArray(reviews) ? reviews : []).map((row) => ({
    kind: 'final_review',
    fromMs: msOfValue(row.requestedAt),
    toMs: String(row.state || '') === 'requested' ? null : msOfValue(row.settledAt),
  })).filter((exclusion) => Number.isFinite(exclusion.fromMs));
}

/** The window, through the injected reader or the flag module. */
function windowMinOf(deps) {
  const read = typeof deps.noProgressActiveMinutes === 'function' ? deps.noProgressActiveMinutes : noProgressActiveMinutes;
  const value = Number(read());
  return Number.isFinite(value) ? value : 0;
}

/**
 * The no-progress verdict for one final-policy lane.
 *
 * GATHERS, then delegates the rule to the PURE `noProgressVerdict`:
 *   progress  P0 lane.createdAt · P1 lane HEAD committer time · P2 newest settled final review ·
 *             P3 newest non-reviewer worker finish · P4 `model_choice.at`
 *   excluded  E1 EM/owner question · E2 `waiting` report on em/owner · E3 landing job · E4 live
 *             usage-limit episode · E5 requested final review
 *   calls     the lead + non-reviewer descendants' `usage_calls.ts`, via the read-pool seam
 *
 * `null` (no T7) when `deps.git` or the read pool is unwired, or when any read throws.
 * @param {Array} [landingJobs] the lane's landing-job records (E3), threaded as an ARGUMENT.
 * @returns {Promise<object|null>}
 */
async function noProgressInputOf(lane, ticketId, cwd, deps = {}, landingJobs = []) {
  const git = typeof deps.git === 'function' ? deps.git : null;
  const runReadPoolOp = typeof deps.runReadPoolOp === 'function' ? deps.runReadPoolOp : null;
  if (!lane || !ticketId || !cwd || !git || !runReadPoolOp) return null;
  try {
    const nowMs = msOf(deps.now);
    const listReviews = typeof deps.listFinalReviews === 'function' ? deps.listFinalReviews : listFinalReviews;
    const reviews = listReviews(deps.db, ticketId);
    const descendants = descendantRowsOf(lane, deps);
    const exclusions = [
      ...questionExclusions(deps.db, ticketId),
      ...waitingReportExclusions(deps.db, ticketId),
      ...landingJobExclusions(landingJobs),
      ...usageLimitExclusions(lane, deps),
      ...reviewExclusions(reviews),
    ];
    const progressAtMs = await progressAtMsOf(lane, cwd, git, reviews, descendants);
    const listSessions = typeof deps.listLaneSessionIds === 'function' ? deps.listLaneSessionIds : defaultLaneSessionIds;
    const sessionIds = listSessions(lane, deps);
    const dbPath = typeof deps.getDbPath === 'function' ? String(deps.getDbPath() || '') : String(deps.dbPath || '');
    const read = typeof deps.readSessionsCallTimes === 'function'
      ? await deps.readSessionsCallTimes({ sessionIds, sinceMs: progressAtMs, nowMs, runReadPoolOp, dbPath })
      : await readSessionsCallTimes({ sessionIds, sinceMs: progressAtMs, nowMs, runReadPoolOp, dbPath });
    const callTsMs = Array.isArray(read && read.callTsMs) ? read.callTsMs : [];
    const verdict = noProgressVerdict({ progressAtMs, nowMs, exclusions, callTsMs, windowMin: windowMinOf(deps) });
    // This lane's read is healthy again — re-arm its REPORTing, so a fault that clears and
    // recurs is reported afresh rather than staying silent forever.
    clearReadFaults(ticketId);
    return verdict;
  } catch (error) {
    // An unreadable ledger/git/marker is NO T7 for this tick, REPORTed ONCE per lane per process
    // (The tick runs every 60 s; a persistent fault must not print one line per lane per minute). The
    // message names the LANE (never a session id), and never escalates on a figure that was not read.
    reportReadFaultOnce(ticketId, lane, error);
    return null;
  }
}

// Report-once custody: the keys already reported in THIS process, one per (lane, fault). A
// later successful read for the lane clears its keys (`clearReadFaults`), so RECOVERY re-arms reporting.
const REPORTED_READ_FAULTS = new Set();

/** The dedupe key for one lane's read fault: the lane ticket id + the fault's `code` (or its message
 *  when it carries none — a bare `Error` has no code). PURE. */
function readFaultKey(ticketId, error) {
  const code = error && error.code ? String(error.code) : '';
  const message = error && error.message ? String(error.message) : String(error || '');
  return `${ticketId}\u0000${code || message}`;
}

/** REPORT one lane's read fault, at most once per key for this process. */
function reportReadFaultOnce(ticketId, lane, error) {
  const key = readFaultKey(ticketId, error);
  if (REPORTED_READ_FAULTS.has(key)) return;
  REPORTED_READ_FAULTS.add(key);
  console.error(`[lane-trial-escalation] no-progress read failed for lane ${lane && lane.slug}; T7 not evaluated:`,
    (error && error.message) || error);
}

/** Forget every read fault recorded for `ticketId` — a successful read re-arms its REPORTing. */
function clearReadFaults(ticketId) {
  const prefix = `${ticketId}\u0000`;
  for (const key of REPORTED_READ_FAULTS) if (key.startsWith(prefix)) REPORTED_READ_FAULTS.delete(key);
}

/**
 * T5's set: the `culpritJobId` of every fix request `isTerminalEscalation` accepts (a red that was
 * escalated as unfixable). `escalationTrigger` intersects it with the lane's own landing-job ids.
 * @returns {Promise<Set<string>>}
 */
async function terminalRedJobIdsOf(deps = {}) {
  const ids = new Set();
  const readFixRequests = typeof deps.readFixRequests === 'function' ? deps.readFixRequests : fixRequest.readFixRequests;
  const isTerminalEscalation = typeof deps.isTerminalEscalation === 'function' ? deps.isTerminalEscalation : fixRequest.isTerminalEscalation;
  const requests = await readFixRequests(deps.landingRoot);
  for (const record of Array.isArray(requests) ? requests : []) {
    if (!record || !isTerminalEscalation(record)) continue;
    const culprit = record.culpritJobId === null || record.culpritJobId === undefined ? '' : String(record.culpritJobId);
    if (culprit) ids.add(culprit);
  }
  return ids;
}

/**
 * Collapse a 'final2' lane's SETTLED final-review rows to ONE verdict
 * per head, in the rows' own (newest-first) order — `request_changes` if any slot's NEWEST verdict
 * requested changes, `approve` only when EVERY reviewer slot (`slotsFor('final2')` = [1, 2]) has settled
 * a verdict for that head. A head with only one settled slot is NOT yet a verdict (it is still being
 * reviewed), so it is dropped. A non-'final2' policy is returned row-for-row unchanged, so a 'final'
 * lane's T4 streak is byte-for-byte today's.
 *
 * Rows are the store's camelCase shape; `reviewerSlot` is treated as 1 when missing (every pre-v88 row
 * is slot 1). The collapsed entry keeps the head's NEWEST row id, so T4's evidence names a real row.
 * @param {Array<object>} rows settled rows, NEWEST FIRST
 * @param {string} policy
 * @returns {Array<{id:string, state:string, verdict:string}>}
 */
function collapseFinalReviewsByHead(rows, policy) {
  const list = Array.isArray(rows) ? rows : [];
  const slots = slotsFor(policy);
  if (slots.length <= 1) return list.map((row) => ({ id: row.id, state: row.state, verdict: row.verdict }));
  const order = [];
  const byHead = new Map();
  for (const row of list) {
    const head = String((row && row.head) || '');
    if (!byHead.has(head)) { byHead.set(head, []); order.push(head); }
    byHead.get(head).push(row);
  }
  const out = [];
  for (const head of order) {
    const headRows = byHead.get(head);
    const newestBySlot = new Map();
    for (const row of headRows) {
      const slot = Number(row && row.reviewerSlot) === 2 ? 2 : 1;
      if (!newestBySlot.has(slot)) newestBySlot.set(slot, row); // rows are newest first
    }
    if (!slots.every((slot) => newestBySlot.has(slot))) continue; // a slot has not settled -> not a verdict
    const anyRc = slots.some((slot) => String(newestBySlot.get(slot).verdict || '') === 'request_changes');
    const allApprove = slots.every((slot) => String(newestBySlot.get(slot).verdict || '') === 'approve');
    if (!anyRc && !allApprove) continue; // a settled slot carried no recognised verdict
    out.push({ id: headRows[0].id, state: headRows[0].state, verdict: anyRc ? 'request_changes' : 'approve' });
  }
  return out;
}

// `finalPolicyInputs` is exported for the meta-test (tests/final-review-escalation.test.js — where it
// MUST live: a root `tests/**` file may not require a CTM module, see that test's banner),
// which feeds a REAL create-written, script-raised marker through the reader and on into
// `escalationTrigger`: the same function production reaches, never a re-spelling of its logic.
module.exports = { trialEscalationInputs, finalPolicyInputs, collapseFinalReviewsByHead };
