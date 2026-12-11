'use strict';

// The PROGRESS CLOCK of a running one-off attempt — "is this
// attempt making progress?" — never a deadline (`deadline_at` is withdrawn).
//
// THE RULE. A running attempt carries `progress_at`, the newest of:
//   (a) a PostToolUse hook for the session (a tool call that RETURNED)          — lib/oneoff/hook-facts.js
//   (b) a `session_edit_paths` row for the session (a file edit)               — lib/session-edit-paths.js
//   (c) a change of the attempt branch's tip, read once per tick              — `git rev-parse <branch>`
//   (d) its OWN landing job reaching a new state (a submit or its progress)
// While that job is non-terminal AND its landing root's runner is alive, the attempt counts as
// PROGRESSING whatever the clock says: queue time is never the session's fault. A progressing
// attempt is never ended and never nudged. Only `noProgress` starts the ladder.
//
// WHAT IS PURE HERE. `progressOf`/`noProgress` are pure functions of (row, facts, now) — the whole
// decision, testable without a clock, a database or a repository. `createFactsReader` is the thin
// production gatherer that reads those facts (the reaper's own injected deps: the git runner, the
// session-edit store, the landing queue), and `createProgressStep` is the reaper's `progressStep`
// hook (lib/oneoff/reaper.js#runProgress): gather → `ledger.noteProgress` → maybe `ladder.step`.

const { ONEOFF_NO_PROGRESS_MS } = require('./constants');
const { listEditPathsAfter } = require('../session-edit-paths');

// A landing job is DONE at these states — the landing queue's own `TERMINAL_STATES`, which
// is what the program watchdog's `WAIT_RESOLVED_STATES` (lib/program/landing-job-of.js, imported by
// watchdog.js:299) is an alias of.
//
// The literal that used
// to be here is DELETED. It was missing `parked_conflict`, so a one-off session whose own job had been
// PARKED still counted as landing-waiting and excused its stall clock indefinitely — work that
// had left the queue with no outcome kept a dead session "in progress" forever. Imported from
// lib/landing/queue, NOT from lib/program/watchdog.js: the old note
// was right that pulling the program-event stack in for four strings is not worth it, and the canonical
// module is the identity-free source both readers already share. Top-level, cycle-free — lib/landing/queue
// pulls in no lib/program and no lib/oneoff module (checked with `require.cache`).
const LANDING_TERMINAL_STATES = require('../landing/queue').TERMINAL_STATES;

function stringOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

function intOf(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : fallback;
}

/**
 * The progress verdict for one attempt — PURE.
 *
 * @param {object} row the ledger row (snake_case as stored: `progress_at`, `progress_kind`, `branch_tip`)
 * @param {{lastToolReturnAt?: number, lastEditAt?: number, branchTip?: string,
 *          ownJob?: {state?: string, at?: number, runnerAlive?: boolean}|null}} facts
 * @param {number} now epoch ms
 * @returns {{progressAt: number, kind: string, landingWait: boolean}}
 */
function progressOf(row = {}, facts = {}, now = Date.now()) {
  const at = intOf(now, Date.now());
  const source = facts && typeof facts === 'object' ? facts : {};
  const rowAt = intOf(row.progress_at, 0);
  const tip = stringOf(source.branchTip);
  // (c) a tip the tick has not seen before IS progress — dated `now`, because only the tick can see it.
  const tipMoved = Boolean(tip) && tip !== stringOf(row.branch_tip);
  const job = source.ownJob && typeof source.ownJob === 'object' ? source.ownJob : null;
  const jobAt = job ? intOf(job.at, 0) : 0;
  // Non-terminal AND the root's runner is alive. An unknown runner fact is NOT a landing wait
  // (only a proven-alive lease excuses the clock), so a broken queue still reads as a real stall.
  const landingWait = Boolean(job)
    && !LANDING_TERMINAL_STATES.includes(stringOf(job.state))
    && job.runnerAlive === true;

  let progressAt = rowAt;
  let kind = stringOf(row.progress_kind) || 'spawn';
  const candidates = [
    [intOf(source.lastToolReturnAt, 0), 'tool'],
    [intOf(source.lastEditAt, 0), 'edit'],
    [tipMoved ? at : 0, 'commit'],
    [jobAt, 'landing'],
  ];
  for (const [stamp, label] of candidates) {
    if (stamp > progressAt) {
      progressAt = stamp;
      kind = label;
    }
  }
  // The queue is the reason this attempt is not progressing: label it, so `land status` and the
  // ladder's own log say so rather than reporting a stale tool call.
  if (landingWait && at - progressAt >= ONEOFF_NO_PROGRESS_MS) kind = 'landing_wait';
  return { progressAt, kind, landingWait };
}

/**
 * Is the unblock ladder due? A landing wait is never "no progress".
 * @returns {boolean}
 */
function noProgress(row, prog, now = Date.now()) {
  const at = intOf(now, Date.now());
  const measured = prog && typeof prog === 'object' ? prog : progressOf(row, {}, at);
  if (measured.landingWait) return false;
  return at - intOf(measured.progressAt, 0) >= ONEOFF_NO_PROGRESS_MS;
}

/**
 * The production FACT GATHERER (one attempt, one tick). Every read is injected so this is testable and
 * so no new git/child-process user appears in lib/ (the reaper already owns the registered git runner):
 *
 *   git(args, {cwd})          the registered git runner (lib/fleet-resolver-tick.js#runGitAsync)
 *   db                        the core handle, for the session_edit_paths read (may be a getter)
 *   listJobs(root)            lib/landing/queue.js#listJobs — the landing job files
 *   runnerSummary(root)       lib/landing/queue.js#runnerSummary — the runner lease's own verdict
 *   readHookFacts(sessionId)   lib/oneoff/hook-facts.js#facts().read
 *
 * A failed read is NEVER progress: an unreadable fact leaves its slot empty (0 / '' / null), which is
 * the honest "no evidence" — the ladder then runs, and a nudge (never an ending) is what happens next.
 *
 * @param {object} deps
 * @returns {(row: object, now: number) => Promise<object>}
 */
function createFactsReader({ git, db = null, listJobs, runnerSummary, readHookFacts } = {}) {
  function handle() {
    const value = typeof db === 'function' ? db() : db;
    return value || null;
  }

  /** (d) the attempt's OWN landing job: newest state change, plus the runner's liveness.
   *  ASYNC because the production reader (`lib/landing/job-snapshot.js`) is async; a sync test stub
   *  that returns a plain array still works, because `await` on a non-promise is a no-op. */
  async function ownJobOf(row, sessionId) {
    if (typeof listJobs !== 'function' || !stringOf(row.landing_root)) return null;
    let jobs = [];
    try {
      jobs = (await listJobs(stringOf(row.landing_root))) || [];
    } catch {
      // expected: no `jobs/` directory yet (nothing was ever submitted from this root) or an
      // unreadable one — "no own job", never a throw on the tick path
      return null;
    }
    const mine = jobs.filter((job) => job && job.submittedBy && stringOf(job.submittedBy.session) === sessionId);
    if (!mine.length) return null;
    let newest = mine[0];
    let newestAt = jobTimeMs(newest);
    for (const job of mine) {
      const at = jobTimeMs(job);
      if (at >= newestAt) {
        newest = job;
        newestAt = at;
      }
    }
    let runnerAlive = null;
    if (typeof runnerSummary === 'function') {
      try {
        const summary = runnerSummary(stringOf(row.landing_root));
        if (summary && typeof summary.alive === 'boolean') runnerAlive = summary.alive;
      } catch {
        // expected: no lease record (no runner has ever claimed this root) reads as "unknown", which
        // is NOT a landing wait — see progressOf above
        runnerAlive = null;
      }
    }
    return { state: stringOf(newest.state), at: newestAt, runnerAlive };
  }

  /** The newest timestamp a job ever recorded, as epoch ms (`land status` reads the same key). */
  function jobTimeMs(job) {
    const timestamps = job && job.timestamps && typeof job.timestamps === 'object' ? job.timestamps : {};
    let newest = 0;
    for (const value of Object.values(timestamps)) {
      const parsed = Date.parse(String(value));
      if (Number.isFinite(parsed) && parsed > newest) newest = parsed;
    }
    return newest;
  }

  return async function readFacts(row = {}, now = Date.now()) {
    const sessionId = stringOf(row.ctm_session_id);
    const facts = { lastToolReturnAt: 0, lastEditAt: 0, branchTip: '', ownJob: null };
    if (typeof readHookFacts === 'function' && sessionId) {
      try {
        const hook = readHookFacts(sessionId) || {};
        facts.lastToolReturnAt = intOf(hook.lastToolReturnAt, 0);
      } catch {
        /* expected: the hook-fact store is in-memory bookkeeping; a failed read is "no evidence" */
      }
    }
    // (b) the newest durable edit row for this session. `sinceTs: 0` = the whole session; the list is
    // ordered oldest first, so the tail is the newest.
    if (sessionId) {
      try {
        const dbHandle = handle();
        if (dbHandle) {
          const rows = listEditPathsAfter(dbHandle, { ctmSessionId: sessionId, sinceTs: 0, untilTs: intOf(now, Date.now()) });
          if (rows.length) facts.lastEditAt = intOf(rows[rows.length - 1].ts, 0);
        }
      } catch {
        /* expected: an unreadable edit store is "no edit evidence" — never a failed tick */
      }
    }
    // (c) the attempt branch's tip, ONE `git rev-parse` per running attempt per tick.
    const branch = stringOf(row.branch);
    if (branch && typeof git === 'function') {
      try {
        facts.branchTip = stringOf(await git(['rev-parse', branch], { cwd: stringOf(row.repo_root) })).trim();
      } catch {
        // expected: the branch is already gone (a release in flight, or another actor deleted it) —
        // an empty tip is "nothing to compare", not a tip change
        facts.branchTip = '';
      }
    }
    if (sessionId) facts.ownJob = await ownJobOf(row, sessionId);
    return facts;
  };
}

/**
 * The reaper's `progressStep` (lib/oneoff/reaper.js#runProgress, called before the terminal steps of
 * the same tick, so a ladder end is dispositioned at once).
 *
 * For every RUNNING row: gather the facts, record newer progress on the row (`noteProgress` is
 * monotonic), and when `noProgress` holds hand the row to the ladder. A landing wait never reaches the
 * ladder. Every failure is caught per row and REPORTED — one bad row must never stop the tick.
 *
 * @param {{readFacts: Function, ladder?: object|null, logger?: object, now?: Function}} deps
 * @returns {(ctx: {ledger: object, now?: number, stats?: object}) => Promise<void>}
 */
function createProgressStep({ readFacts, ladder = null, logger = console, now = Date.now } = {}) {
  if (typeof readFacts !== 'function') throw new TypeError('createProgressStep: readFacts is required');

  function warn(line) {
    if (logger && typeof logger.warn === 'function') logger.warn(line);
  }

  return async function progressStep({ ledger, now: tickNow = undefined, stats = null } = {}) {
    const at = intOf(tickNow, intOf(now(), Date.now()));
    for (const row of ledger.open({ states: ['running'] })) {
      try {
        const facts = (await readFacts(row, at)) || {};
        const prog = progressOf(row, facts, at);
        const tip = stringOf(facts.branchTip);
        const moved = prog.progressAt > intOf(row.progress_at, 0) || (Boolean(tip) && tip !== stringOf(row.branch_tip));
        if (moved) {
          ledger.noteProgress(row.id, { at: prog.progressAt, kind: prog.kind, branchTip: tip || undefined });
        }
        if (!noProgress(row, prog, at)) continue;
        if (stats) stats.noProgress = intOf(stats.noProgress, 0) + 1;
        if (!ladder) continue;
        const result = await ladder.step(row, prog);
        if (stats && result && result.rung) stats.laddered = intOf(stats.laddered, 0) + 1;
      } catch (error) {
        if (stats) stats.errors = intOf(stats.errors, 0) + 1;
        warn(`[oneoff] progress step for ${stringOf(row && row.id)} failed: ${(error && error.message) || error}`);
      }
    }
  };
}

module.exports = {
  progressOf,
  noProgress,
  createFactsReader,
  createProgressStep,
  LANDING_TERMINAL_STATES,
};
