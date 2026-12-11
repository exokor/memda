'use strict';

// The two sweeps that
// WATCH the holders and raise attention — the landing job-file watch and the hold deadline.
//
// "the queue writes, CTM delivers". The landing runner runs without CTM, so it only writes
// `hold`/`attention` into the job file; this sweep reads CHANGED job files (per-repo directory
// `mtimeMs` watermark, per-file `mtimeMs`, async fs only — never a blocking read, because CTM's main
// thread serves every session) and enqueues the undelivered attention ids. A CTM restart loses
// nothing: the job file is the record, so the first pass after start reads every file it finds.
//
// A terminal job whose submitter has NO live asyncRewake watcher lock gets ONE `outcome`
// attention, so a backgrounded `land submit` or a Codex submitter hears the result. A job that settled
// BEFORE this process started, by more than OUTCOME_FRESH_GRACE_MS, is HISTORY (review follow-up): the
// first pass reads every job file in the queue, and re-raising a delivered outcome on every restart is
// a flood, not a delivery.
//
// The outcome is a RECIPIENT SET,
// not one session — the submitter (still suppressed by a live watcher) plus every local program lane
// whose newest report says it is waiting on that job (`waitersOf`), with the waiter's text naming the
// submitter.
//
// This paragraph SUPERSEDES
// two of the rules above. Every recipient is now gated on `isSessionLive(id) === true` (the
// "raised even when the submitter is absent" rule is REVERSED: an absent session is not told), and two
// notices are DELETED outright: the per-member code-red attention and the post-merge `reverted`
// notice. A red on main reaches the OWNER (lib/landing-fix-sessions.js's push) and `land status`;
// it reaches no member, submitter, culprit or waiter session. The deadline re-raise is gated the same way.
//
// An attention that has been delivered and not acted on within ATTENTION_ACT_DEADLINE_MS, or
// whose target is gone, marks the hold escalated (lib/landing/queue-holds.js, injected) and —
// for the unacted case — re-raises once with a `:escalated` cause. Nothing is ever auto-cancelled.
//
// A conflict hold NOBODY acted on for
// LAND_CONFLICT_PARK_MS (default: the same 24 h act deadline) leaves the queue — this sweep is what
// parks it (`parkConflictHold`, injected, under the queue mutex) and what tells the submitter ONCE
// (`landing:parked_conflict`). It runs on every box with CTM, including a box with no runner, and it
// is driven by the JOB FILES alone: whether an attention row exists, whether the session is live and
// whether an escalation was already marked make no difference, because a hold nobody writes is
// exactly the case that no attention-deadline row can see.
//
// DELIVERY
// is the half that was left out. The sweep used to MARK a hold escalated (`markHoldEscalated`) and then
// skip a `target_gone` row outright — "there is no session left to re-deliver to" — so a card
// could address a session on ANOTHER box, settle `target_gone`, and deliver an escalation for nobody. Three rules close it (createLandingEscalation below):
//
//   1. A notice is only ever raised for a session this box OWNS. A job whose submitter session
//      lives elsewhere (`forwarded.from` — the imported half of a hand-off; a mirror's own job carries
//      `forwarded` WITHOUT `from`) is not this box's to notify: `escalateConflict` is the answer.
//   2. An escalation is DELIVERED to a recipient that exists — the job's lane EM through the stage-event
//      seam (the mechanism lib/program/escalation.js:208-228 uses), else the owner surface through
//      lib/landing-fix-sessions.js#createCodeRedNotifier. No third channel.
//   3. Nothing is dropped for being unaddressable: an outcome whose submitter is gone, a hold whose
//      submitter is not local, and a job in ANY non-terminal state past a MEASURED bound (`STALE_JOB_MS`)
//      each escalate rather than pass in silence.
//
// Every dependency is injected: `router` is the program event router (lib/program/events.js) and the
// platform facts (`listLandingRoots`, `readJobAsync`, `isSessionLive`, `hasLiveWatcher`,
// `markHoldEscalated`, `now`, plus `laneOfJob`, `enqueueStageEvent`, `notifyOwnerConflict`) are
// functions, each with a safe default — a box that wires none of them still DELIVERS, to the owner,
// instead of marking and dropping.

const fs = require('node:fs');
const path = require('node:path');
// The launcher is
// lib/process-launch.js's execFile, NOT node:child_process's. `commonDirFor` runs from the 2 s program
// drain, and on Linux libuv forks on the calling thread — from a multi-GB CTM every first-seen cwd
// cost a page-table copy of the whole heap. process-launch
// forwards the call to workers/spawn-broker-process.js on the brokered path and is otherwise a
// byte-for-byte pass-through.
const { execFile } = require('../process-launch');
const { promisify } = require('node:util');

const { buildAttention, ATTENTION_ACT_DEADLINE_MS, ATTENTION_PROGRAM_ID } = require('../attention');
// The two PURE readers of a conflict hold — "when did this conflict start"
// (which is not `hold.since`; see `conflictFirstSince`) and the one age format. The landing module
// owns them, this sweep reads them; lib/landing/queue-holds.js requires nothing from lib/program, so
// the edge is acyclic (the same direction lib/program/watchdog-wiring.js already takes).
// `noticeTargetIsLocal` joins them — the ONE locality rule for a landing
// notice, owned by the module that writes the hold, so the raiser and the sweep that delivers it cannot
// drift apart on who a job's submitter is.
// `formatAge` moved with the escalation unit (lib/program/conflict-escalate.js requires it there);
// the two readers this file still raises and parks with stay here.
const { conflictFirstSince, conflictFirstAttempt, noticeTargetIsLocal, holdNoticeOf, remoteHoldNoticeOf } = require('../landing/queue-holds');
// The escalation unit, its bounds and the conflict-resolution pass moved VERBATIM to
// lib/program/conflict-escalate.js when this file reached its 1500-line ceiling. Everything that moved
// is re-exported at the bottom, so this module's own importers are unchanged by the split; nothing was
// added or removed in the move itself.
const {
  createLandingEscalation, conflictParkMs, parkedPathSummary, parkedConflictDetail,
  PARKED_CONFLICT_REASON, STALE_JOB_MS, newestTimestampMs, escalationDetail,
  resolveHeldConflict, hasPendingResolve, workdirForJob,
} = require('./conflict-escalate');
// The program-store readers the waiter
// reader needs. store-read.js is a leaf (its own require graph is empty), so this edge is acyclic.
const { latestReports, listLanes } = require('./store-read');

// The resolution shape is normalized at the call site (commonDirFor), exactly as
// lib/api/permissions.js#runGit does: the hermetic test runner's child-process guard re-wraps
// `child_process.execFile` and drops `util.promisify.custom`, so under the runner this promise
// resolves with the bare stdout STRING rather than `{ stdout, stderr }`. Destructuring `stdout` off
// that string reads `undefined` and the reader would answer "no roots" for every session, which is
// the production failure this module exists to end, so it must not come back through the harness.
// The binding swap (above) keeps `util.promisify.custom` on the launcher, so the promise today
// resolves `{ stdout, stderr }`; the normalization stays as the one rule for both paths — the native
// pass-through still calls whatever `child_process.execFile` is at call time.
const execFileAsync = promisify(execFile);

// lib/landing/queue/init/01.js#TERMINAL_STATES is the source of truth and is IMPORTED here, never
// re-spelled. The old
// "duplicated rather than required so this module's require graph stays a reader + a router" note was
// wrong on its own terms — this module already requires `../landing/queue-holds` two lines down, and the
// queue load graph does not reach lib/program, so the edge is an import rather than a cycle.
//
// `parked_conflict` is terminal for the QUEUE — this file needs it so a parked
// job's stored conflict notice is history (rule 2 below) rather than "still held" (rule 1). `PARKED_STATE`
// now comes from the same canonical module (`queue-holds.js`), collapsing the second copy
// name; the comparison at `outcomeAttention` below is deliberate and stays.
const { TERMINAL_STATES, PARKED_STATE } = require('../landing/queue');

// The
// per-member code-red notice and the post-merge `reverted` notice are DELETED, not flagged off. The
// queue must never notify, wake or ask a member, submitter, culprit or waiter session about a
// post-merge red on main: the owner's push (lib/landing-fix-sessions.js#createCodeRedNotifier) and
// `land status` carry that, and nothing else does.


// (review follow-up): the window in which a job that
// settled while CTM was down or restarting is still NEWS. The per-root watermark starts empty, so the
// first pass after every CTM start reads every job file the queue has; without this
// guard every historical terminal job would raise a fresh outcome, because the watcher that delivered
// most of them is long gone — a watcher killed by a signal leaves its lock file BEHIND (it is not
// removed on exit) and an absent submitter is no longer skipped. `hasLiveWatcher` is what tells a
// leftover lock apart from a live watcher: it decides liveness by pid AND the pid's start time, so a
// recycled pid cannot keep an old lock looking live. Older than the window = history, raised for
// nobody.
const OUTCOME_FRESH_GRACE_MS = 15 * 60 * 1000;

// event, and a freshly created one is still picked up within a pass or two of this window.
const JOBS_DIR_TTL_MS = 30_000;

/** alive-unless-EPERM. ESRCH means the watcher is gone; EPERM means the pid exists but belongs
 *  to another user — still a live watcher, and still the one that will deliver the outcome. */
function pidAliveAllowingEperm(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    /* expected: ESRCH is a stale (or recycled) lock — the caller then raises the notice */
    return Boolean(error) && error.code === 'EPERM';
  }
}

function asRoots(value) {
  return Array.isArray(value) ? value.filter((root) => typeof root === 'string' && root) : [];
}

/**
 * Has this
 * (job, session, state) outcome ALREADY reached the session? True when a watcher lock is live — the
 * watcher is about to print it — or when its delivered marker records this SAME state. The marker is
 * what closes the hole: the watcher writes it immediately before its exit 2 and DELETES its lock
 * on the way out (`main`'s `finally`), so "no live lock" on its own used to mean "raise the notice",
 * and the session heard one landing twice.
 *
 * A DIFFERENT state is not covered — a later terminal state for the same (job, session) is news — and a
 * marker for another session or job is never consulted. A reader that THROWS propagates to the
 * caller, which keeps its existing policy (report and raise nothing this tick; an unreadable lock
 * counts as watched). `hasLiveWatcher` is injected because the production liveness rule (pid AND
 * start time) is built in `createLandingReads` below; the delivered-state reader defaults to the
 * watcher's own exported one so writer and reader share one path rule.
 */
async function watchedOrDelivered(root, jobId, session, state, deps = {}) {
  const hasLiveWatcher = typeof deps.hasLiveWatcher === 'function' ? deps.hasLiveWatcher : async () => false;
  if ((await hasLiveWatcher(root, jobId, session)) === true) return true;
  const deliveredState = typeof deps.landingDeliveredState === 'function' ? deps.landingDeliveredState : readLandingDeliveredState;
  return (await deliveredState(root, jobId, session)) === String(state ?? '');
}

/** The delivered marker's reader, lazily reaching the watcher that writes it (lib/landing/
 *  rewake-watch.js is not loaded until a root is actually swept — the same posture as the queue
 *  reader at the bottom of this file). */
async function readLandingDeliveredState(root, jobId, sessionId) {
  const { landingDeliveredState } = require('../landing/rewake-watch');
  return landingDeliveredState(root, jobId, sessionId);
}

/**
 * The instant a terminal job settled, read from the queue's `timestamps` — keyed by the STATE a
 * job entered (`landed`/`failed`/`canceled`/`blocked`), with the fallback order the watchdog already
 * uses (lib/program/watchdog.js#jobSettledAtMs). Duplicated rather than required: that edge would close
 * the require cycle createWaitersOf's docblock describes.
 *
 * Only a non-empty ISO string counts. Anything else (a number, an object, '') is "no usable stamp" —
 * deliberately, because `Date.parse(1234)` reads as the YEAR 1234 and would silently classify a
 * malformed record as ancient history; the caller treats unknown as fresh (raise) instead.
 * @returns {number|null} epoch ms, or null when the record carries no usable stamp
 */
function outcomeSettledAtMs(job) {
  const timestamps = job && job.timestamps && typeof job.timestamps === 'object' ? job.timestamps : {};
  const state = job && job.state ? String(job.state) : '';
  const stamped = (state ? timestamps[state] : undefined) || timestamps.landed || timestamps.failed
    || timestamps.canceled || timestamps.blocked || timestamps.gated;
  if (typeof stamped !== 'string' || !stamped) return null;
  const parsed = Date.parse(stamped);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * A stored `job.attention` notice is
 * raised only while it is CURRENT — anything else is history, and the first pass after a CTM start
 * reads EVERY job file (the watermark starts empty), so without this rule the restart that enables the
 * landing sweep would replay every notice the queue has ever written. Pure, and exported so the rule is testable on its own.
 *
 * Rule 1 — a job that has NOT settled and whose hold still carries the notice's own reason is being
 * held right now: the session must still act, whatever the notice's age. Rule 2 — otherwise the notice
 * is news only inside the same restart window the outcome notices use (OUTCOME_FRESH_GRACE_MS). An
 * unreadable `raised_at` is FRESH for a non-terminal job (an unreadable record must not silently
 * swallow a real notice) and history for a terminal one (nothing is held, so there is nothing to act
 * on).
 * @param {object} job         the landing job record
 * @param {object} attention   job.attention ({ id, session, reason, raised_at, ... })
 * @param {number} startedAtMs the sweep's construction time (the same startedAtMs outcomeAttention uses)
 * @returns {boolean}
 */
function storedAttentionIsCurrent(job, attention, startedAtMs) {
  const state = job && job.state ? String(job.state) : '';
  // A PARKED job's notice is history, whatever its age — the park has its own ONE
  // notice (`PARKED_CONFLICT_REASON`) and the hold it described is gone (it is in `holdHistory`), so
  // re-raising the conflict text here would be a second notice for one event.
  if (state === PARKED_STATE) return false;
  const terminal = TERMINAL_STATES.includes(state);
  const hold = job && job.hold && typeof job.hold === 'object' ? job.hold : null;
  if (!terminal && hold && hold.reason === (attention ? attention.reason : undefined)) return true;
  // Only a string stamp is a time (the outcomeSettledAtMs rule): Date.parse(1234) is the year 1234.
  const stamp = attention && typeof attention.raised_at === 'string' ? attention.raised_at : '';
  const parsed = stamp ? Date.parse(stamp) : NaN;
  if (Number.isFinite(parsed)) return parsed >= startedAtMs - OUTCOME_FRESH_GRACE_MS;
  return !terminal;
}

/**
 * The box that FORWARDED this job here, or `''`. A non-empty value is the only way a
 * job can be held with no local notice row (`lib/landing/queue-holds.js#noticeTargetIsLocal` is true for
 * every other job), and it is therefore also the only case where the sweep has to ask the box-id helper
 * whether that box is one of this machine's own — the same-machine mirror.
 * @param {object} job the landing job record
 * @returns {string}
 */
function forwardedFromOf(job) {
  const forwarded = job && job.forwarded && typeof job.forwarded === 'object' ? job.forwarded : null;
  return forwarded && typeof forwarded.from === 'string' ? forwarded.from.trim() : '';
}

/**
 * The MIRROR half of the hold record — a job that was forwarded TO an integrator
 * (`forwarded.integrator`) whose work that integrator has since HELD (`forwarded.remoteHold`, written
 * by `lib/landing/forward.js#syncForwardedOnce`). This is the job the incident left silently reading
 * `forwarded`; the sweep owes its own session one notice that says otherwise. Distinct from
 * `forwardedFromOf` (which reads the OTHER direction, on the integrator's copy): a mirror's record has
 * no `from`, an integrator's has no `remoteHold`.
 * @param {object} job the landing job record
 * @returns {object|null} the carried remote hold, or null
 */
function remoteHoldOf(job) {
  const forwarded = job && job.forwarded && typeof job.forwarded === 'object' ? job.forwarded : null;
  const hold = forwarded && forwarded.remoteHold && typeof forwarded.remoteHold === 'object' ? forwarded.remoteHold : null;
  return hold && hold.reason ? hold : null;
}

/**
 * (review follow-up): the attention STORE — read/write over `program_events`
 * for kind `'attention'`. It lives HERE rather than inline in lib/program/events.js#createEventRouter
 * so that function stays inside its file-size budget; the router composes it in one line and exposes
 * the same three names, so every caller (the holders, the deadline sweep, the tests) is unchanged.
 *
 * Cost matters: this runs on a 2 s drain tick. `hasAttention` is ONE indexed-shape lookup with
 * `LIMIT 1` — it never loads or JSON-parses the attention set. `attentionRows` is the deadline
 * sweep's reader and is narrowed in SQL to the only rows that can still escalate.
 *
 * deps:
 *   handle  () => db   the program-domain handle (throws when the tables are absent — caught below)
 *   enqueue ({programId,target,kind,payload}) => Promise<number|null>   the router's own enqueue
 * @returns {{raiseAttention:Function, hasAttention:Function, attentionRows:Function}}
 */
function createAttentionStore(deps = {}) {
  const handle = typeof deps.handle === 'function' ? deps.handle : () => null;
  const enqueue = typeof deps.enqueue === 'function' ? deps.enqueue : async () => null;

  /**
   * Has this attention already been enqueued for this target? ONE row lookup — the id lives
   * inside `payload_json`, so the match is `json_extract`, not a scan-and-parse of every attention
   * row (which is what this was, and what made it O(rows) per job per tick).
   */
  function hasAttention(target, attentionIdValue) {
    const wanted = String(attentionIdValue === undefined || attentionIdValue === null ? '' : attentionIdValue);
    if (!wanted) return false;
    try {
      return Boolean(handle().prepare(
        "SELECT 1 FROM program_events WHERE kind = 'attention' AND target_ctm_session_id = ?"
        + " AND json_extract(payload_json, '$.id') = ? LIMIT 1",
      ).get(String(target), wanted));
    } catch {
      /* expected: the program tables do not exist yet (a database that never ran a program) —
         nothing can have been raised, so nothing is deduped away */
      return false;
    }
  }

  /**
   * Deliver ONE attention through the existing drain. Idempotent per `attention.id`: a
   * holder that re-raises the same record (the landing sweep runs every tick) adds no second row.
   * @param {object} attention a lib/attention.js#buildAttention record
   * @returns {Promise<number|null>} the event id, or null when it was already present (or malformed)
   */
  async function raiseAttention(attention) {
    const id = attention && attention.id ? String(attention.id) : '';
    const target = attention && attention.session ? String(attention.session) : '';
    if (!id || !target) return null;
    if (hasAttention(target, id)) return null;
    return enqueue({ programId: ATTENTION_PROGRAM_ID, target, kind: 'attention', payload: attention });
  }

  /**
   * The deadline sweep's reader. Narrowed IN SQL to the only rows that can still escalate — a
   * landing attention that was delivered (`delivered_at_ms` set) or whose target is gone. A pending
   * row has no deadline to miss yet, and a non-landing source has no hold to escalate, so neither is
   * ever loaded. Oldest first.
   */
  function attentionRows() {
    let rows;
    try {
      rows = handle().prepare(
        "SELECT id, target_ctm_session_id, payload_json, state, delivered_at_ms FROM program_events"
        + " WHERE kind = 'attention' AND (state = 'target_gone' OR delivered_at_ms IS NOT NULL)"
        + " AND json_extract(payload_json, '$.source') = 'landing' ORDER BY id ASC",
      ).all();
    } catch {
      /* expected: no program tables yet — nothing has ever been raised, so there is nothing to
         escalate */
      return [];
    }
    return rows.map((row) => {
      let payload = null;
      try {
        payload = JSON.parse(String(row.payload_json == null ? '' : row.payload_json));
      } catch {
        /* expected: a hand-edited payload_json degrades to an empty record rather than crashing */
        payload = null;
      }
      return {
        id: Number(row.id),
        target: String(row.target_ctm_session_id),
        state: String(row.state),
        deliveredAtMs: row.delivered_at_ms === null || row.delivered_at_ms === undefined ? null : Number(row.delivered_at_ms),
        payload: payload && typeof payload === 'object' ? payload : {},
      };
    });
  }

  return { raiseAttention, hasAttention, attentionRows };
}


/**
 * The sweep's injected platform facts, each normalized to its safe default in ONE place. Kept out of
 * `createAttentionSweeps` (which is measured by the function-size ratchet) so that factory is only its
 * passes; the returned keys are exactly the `deps` keys the `createAttentionSweeps` docblock below
 * documents. Pure: no default reads anything, so the normalization is behaviour-neutral.
 * @param {object} deps the sweep's injected dependencies
 * @returns {object} the same keys, defaults filled in
 */
function resolveAttentionSweepDeps(deps = {}) {
  return {
    router: deps.router && typeof deps.router === 'object' ? deps.router : null,
    listLandingRoots: typeof deps.listLandingRoots === 'function' ? deps.listLandingRoots : async () => [],
    readJobAsync: typeof deps.readJobAsync === 'function' ? deps.readJobAsync : async () => null,
    isSessionLive: typeof deps.isSessionLive === 'function' ? deps.isSessionLive : () => false,
    hasLiveWatcher: typeof deps.hasLiveWatcher === 'function' ? deps.hasLiveWatcher : async () => false,
    // The watcher's delivered marker, read through the module-level reader below
    // (createLandingReads exposes the identical function, which production spreads in). A sweep built
    // without it — the unit tests' own — still reads real markers instead of re-raising a delivered
    // outcome.
    landingDeliveredState: typeof deps.landingDeliveredState === 'function' ? deps.landingDeliveredState : readLandingDeliveredState,
    // The local binding is named `Async` (the sync name is banned in this file) but the
    // injected dep KEY stays `markHoldEscalated` / `parkConflictHold`, so every existing test double and
    // every caller's spread is unchanged.
    markHoldEscalatedAsync: typeof deps.markHoldEscalated === 'function' ? deps.markHoldEscalated : null,
    // The conflict-hold expiry writer, injected the same way — absent (a box without
    // the module) means the parking pass is inert, never a throw.
    parkConflictHoldAsync: typeof deps.parkConflictHold === 'function' ? deps.parkConflictHold : null,
    // WHO ELSE waits on the job — the local,
    // un-ended program lanes whose newest report names it (createWaitersOf below is production's reader).
    // Absent → no waiter is ever added, exactly the earlier sweep.
    waitersOf: typeof deps.waitersOf === 'function' ? deps.waitersOf : async () => [],
    // The cwd count the first-pass log
    // line warns on. A pure diagnostic: absent (or throwing) reads as 0, which only ever downgrades a
    // warn to a log — it can never break the pass it reports on.
    sessionsWithCwd: typeof deps.sessionsWithCwd === 'function' ? deps.sessionsWithCwd : () => 0,
    // THIS MACHINE'S OWN landing box ids, read once per sweep instance through the
    // production reader (`createLandingReads#localBoxIds`, which resolves each session's clone with
    // `lib/program/hold-propagate.js#localBoxId` — an existing box-id helper, never a literal). Absent
    // (every unit test's own sweep) is EMPTY, i.e. the earlier answer: a job with a non-empty
    // `forwarded.from` names another box. It is read LAZILY (only when a job actually carries
    // `forwarded.from`), so a box with no forwarded job never spawns the helper.
    localBoxIds: typeof deps.localBoxIds === 'function' ? deps.localBoxIds : async () => [],
    // The queue-order reader, for the position in a rebuilt notice's sentence. Absent ⇒ `'?'`, exactly
    // the fallback `positionInOrder` writes for a job the order does not name.
    readQueueOrder: typeof deps.readQueueOrder === 'function' ? deps.readQueueOrder : async () => null,
    nowFn: typeof deps.now === 'function' ? deps.now : () => Date.now(),
  };
}


/**
 * deps:
 *   router           the program event router: raiseAttention(record), hasAttention(target, id),
 *                    attentionRows() (lib/program/events.js)
 *   listLandingRoots async () => string[]              `<git common dir>/landing` roots to watch
 *   readJobAsync     async (root, file) => job|null    one job file, JSON-parsed; null on any error
 *   isSessionLive    (id) => boolean                   the drain's own liveness rule
 *   hasLiveWatcher   async (root, jobId, sessionId) => boolean   the asyncRewake lock, pid-tested
 *   landingDeliveredState async (root, jobId, sessionId) => string|null   the delivering
 *                    watcher's `.delivered` marker for that (job, session), or null; absent → the
 *                    module-level reader (lib/landing/rewake-watch.js#landingDeliveredState)
 *   waitersOf        async (jobId) => string[]         the sessions whose newest program
 *                    report names the job as the landing job they wait on (createWaitersOf is
 *                    production's reader; absent → no waiter is ever added)
 *   markHoldEscalated (root, jobId, {why}) => void     the queue-holds writer; ABSENT today, and
 *                    an absent writer must skip escalation rather than throw (the writer arrives
 *                    later)
 *   parkConflictHold (root, jobId, {why, now}) => job  the parking writer, under the queue
 *                    mutex; an ABSENT writer skips the whole parking pass rather than throwing
 *   sessionsWithCwd  () => number                      the tripwire input: how many sessions carry
 *                    a `cwd`. Read ONLY by the first-pass log line; absent → 0 (log, never warn)
 *   now              () => number                      the clock (tests inject a fake); the value it
 *                    returns at construction is `startedAtMs`, the freshness cut-off
 * @returns {{sweepLandingAttention:Function, sweepAttentionDeadlines:Function}}
 */
function createAttentionSweeps(deps = {}) {
  const {
    router, listLandingRoots, readJobAsync, isSessionLive, hasLiveWatcher, landingDeliveredState,
    markHoldEscalatedAsync, parkConflictHoldAsync, waitersOf, sessionsWithCwd,
    localBoxIds: localBoxIdsDep, readQueueOrder, nowFn,
  } = resolveAttentionSweepDeps(deps);

  function nowMs() {
    const value = Number(nowFn());
    return Number.isFinite(value) ? value : Date.now();
  }

  // This PASS's box-id fact, recomputed once per tick (`sweepLandingAttention` resets it to
  // `null` on entry). It must NOT be memoized for the instance's life: the session list changes at
  // runtime, so a pass that saw no session in the mirror clone would freeze `[]` forever and every
  // later same-machine forwarded hold would stay silent — the incident again. Within ONE pass the
  // fact is one union read (lazily, and only when a job actually carries `forwarded.from`); the
  // expensive per-cwd resolution stays cached in `createLandingReads#localBoxIds`. `null` is the
  // value `noticeTargetIsLocal` reads as "no fact"; a failed read is not cached, so the rest of this
  // pass (and the next tick) asks again.
  let selfBoxIdsCache = null;
  async function selfBoxIdsNow() {
    if (selfBoxIdsCache !== null) return selfBoxIdsCache;
    try {
      const ids = await localBoxIdsDep();
      selfBoxIdsCache = Array.isArray(ids) ? ids : [];
      return selfBoxIdsCache;
    } catch (error) {
      // REPORT: an unreadable box-id fact leaves this tick at today's answer (a forwarded job is not
      // local); the job file is unchanged, so the next pass reads it and asks again.
      console.error('[program-events] local landing box id read failed:', (error && error.message) || error);
      return null;
    }
  }

  // The escalation and the stale-job bound live in their own unit
  // (`createLandingEscalation` above), fed with this sweep's own readers so the two passes raise through
  // ONE raise path and deliver through ONE pair of channels. `deps` may override the three delivery
  // seams (`laneOfJob`, `enqueueStageEvent`, `notifyOwnerConflict`) and the bound (`staleJobMs`).
  const escalation = createLandingEscalation({
    router, readJobAsync, markHoldEscalated: markHoldEscalatedAsync, nowMs, targetIsLive, raiseOnce,
    laneOfJob: deps.laneOfJob, enqueueStageEvent: deps.enqueueStageEvent,
    notifyOwnerConflict: deps.notifyOwnerConflict, staleJobMs: deps.staleJobMs,
  });
  const escalateConflict = escalation.escalateConflict;

  /** The first COMPLETE pass logs one line, once per sweeps instance (a 2 s tick must not). */
  let rootsLogged = false;

  // (review follow-up): WHEN this sweep started, from the same injected clock. The first landing
  // pass reads every job file (the watermark starts empty), so the outcome notices are filtered against
  // "settled after this process started, within the restart window" — see OUTCOME_FRESH_GRACE_MS.
  const startedAtMs = nowMs();

  // Per-root watermarks, only ever updated AFTER a root's pass completes: `dirMtimeMs` is the
  // unchanged-directory fast path (an idle queue costs one stat), `files` is the per-file watermark
  // that decides whether a job file is read at all.
  const rootState = new Map();
  // The `<root>/fix-requests` mtime map went with codeRedAttentions — the sweep reads
  // job files only.
  // Per root, the ids whose job file carries a CONFLICT hold → the epoch ms its conflict
  // started. Kept ACROSS passes on purpose: the whole case is a hold NOBODY writes for 24 h, so the
  // jobs-directory fast path (which exists to avoid re-reading every job file every 2 s) must not be what
  // hides it. It is refreshed by every pass whose directory mtime moved (each job write is an atomic
  // rename into that directory, so a moved mtime is exactly "some job file changed").
  const parkCandidates = new Map();
  const rememberConflictHold = (candidates, job) => {
    const id = job && job.id ? String(job.id) : '';
    if (!id) return;
    const firstSince = conflictFirstSince(job);
    const firstMs = firstSince === null ? NaN : Date.parse(firstSince);
    if (job.state !== 'queued' || !job.hold || job.hold.reason !== 'conflict' || !Number.isFinite(firstMs)) {
      // Not a live conflict hold any more (released, parked, another reason, or a record with no
      // readable age — which can only under-park, never park early).
      candidates.delete(id);
      return;
    }
    candidates.set(id, firstMs);
  };

  /** Raise once per id: skip when the row is already there, and never let one raise kill the sweep. */
  async function raiseOnce(record) {
    if (!router || typeof router.raiseAttention !== 'function') return null;
    try {
      if (typeof router.hasAttention === 'function' && router.hasAttention(record.session, record.id)) return null;
      const id = await router.raiseAttention(record);
      return id === undefined ? null : id;
    } catch (error) {
      // REPORT: a store failure on one notice must not stop the rest of the pass; the next tick
      // re-reads the same job file (the watermark only moves once the root's pass completes).
      console.error('[program-events] raiseAttention failed:', (error && error.message) || error);
      return null;
    }
  }

  /**
   * (2) the outcome notices for one terminal job — one
   * for the submitter (unless a live rewake watcher delivers it itself) and one per declared
   * waiter — and ONLY for a recipient whose session is LIVE: a landing attention is
   * for a session that can act on it, so a target the platform calls dead is never told.
   *
   * (review follow-up): a job that settled BEFORE this process started, by more than
   * OUTCOME_FRESH_GRACE_MS, is history — no record for the submitter and none for a waiter. Without it
   * the first pass after a restart re-raises every terminal job in the queue.
   *
   * `postMergeCulprit` raises NOTHING here — the post-merge verdict is runner-side
   * evidence for `land status` / `land inspect`, and no session is ever woken about a red on
   * main. `outcomeFresh` alone decides whether an outcome is raised.
   *
   * "nobody could be told" is not "nothing to do". A fresh outcome whose
   * submitter this box must not or cannot notify — no session in the record, a session that lives on
   * another box (`noticeTargetIsLocal`), or one `isSessionLive` says is GONE, which is a LOCAL-ONLY
   * verdict — ESCALATES (`escalateConflict`) instead of vanishing.
   * That is a side effect on the same call, reported rather than thrown: the records this function
   * returns are unchanged, and the waiters below are still raised (a waiter is its own recipient).
   * This happens AFTER the freshness gate, so a restart never escalates the queue's history.
   * @returns {Promise<object[]>} zero or more lib/attention.js records
   */
  async function outcomeAttention(root, job, selfBoxIds = null) {
    const jobId = job.id === undefined || job.id === null ? '' : String(job.id);
    const state = String(job.state || '');
    const session = job.submittedBy && job.submittedBy.session ? String(job.submittedBy.session) : '';
    if (!jobId || !TERMINAL_STATES.includes(state)) return [];
    // A PARK is not an outcome. The job left the queue because nobody acted, and it
    // gets its own ONE notice from the parking pass — the outcome path must not add a second, and the
    // two would not even agree on why it left.
    if (state === PARKED_STATE) return [];
    // Stale outcomes are dropped before any dep is read. A settle instant we cannot read is
    // treated as FRESH — an unreadable record must not silently swallow a real outcome.
    const settledAt = outcomeSettledAtMs(job);
    const outcomeFresh = settledAt === null || settledAt >= startedAtMs - OUTCOME_FRESH_GRACE_MS;
    if (!outcomeFresh) return [];
    // An outcome addressed to a session this box does not own is not this box's to
    // raise — the notice would be settled `target_gone` seconds later (the incident) or delivered by
    // the wrong box. Escalate to the recipient that EXISTS and raise nothing locally.
    // `selfBoxIds` is the caller's own fact, so a job forwarded from this machine's OWN mirror is
    // local here — exactly as its hold notice is (see `attentionsForJob`).
    if (!session || !noticeTargetIsLocal(job, selfBoxIds)) {
      await escalateConflict(root, jobId, { why: session ? 'submitter_not_local' : 'submitter_absent', job });
      return [];
    }
    // Every session whose newest program report names this job is a recipient too. A waiter
    // that IS the submitter is not a second recipient (one notice per recipient), and a reader that
    // fails is reported and adds nothing rather than losing the submitter's notice.
    const seen = new Set();
    let waiters = [];
    try {
      waiters = await waitersOf(jobId);
    } catch (error) {
      // REPORT: a waiter read we cannot complete adds no waiter this tick; the submitter's notice (and
      // the next tick's re-read of the same job file) are unaffected.
      console.error('[program-events] waiters read failed:', (error && error.message) || error);
      waiters = [];
    }
    const others = [];
    for (const waiter of Array.isArray(waiters) ? waiters : []) {
      const waiterSession = waiter === undefined || waiter === null ? '' : String(waiter);
      if (!waiterSession || waiterSession === session || seen.has(waiterSession)) continue;
      seen.add(waiterSession);
      others.push(waiterSession);
    }
    // The liveness verdict GATES every recipient — the submitter and each waiter.
    // Only an explicit `true` is live; an unreadable verdict still skips the tick (REPORT below), and a
    // target the platform calls dead is dropped here rather than raised and settled `target_gone` later.
    let submitterLive = false;
    const liveOthers = [];
    try {
      submitterLive = (await isSessionLive(session)) === true;
      for (const waiterSession of others) {
        if ((await isSessionLive(waiterSession)) === true) liveOthers.push(waiterSession);
      }
    } catch (error) {
      // REPORT: an unreadable liveness verdict leaves every notice unraised this tick; the next tick
      // re-reads the job file (the watermark has not moved past it) and tries again.
      console.error('[program-events] attention liveness read failed:', (error && error.message) || error);
      return [];
    }
    // The submitter is this box's own session and the platform calls it
    // DEAD. That used to be the end of the outcome — the notice was dropped here, silently, which
    // is how "the outcome reached nobody" stayed invisible. Escalate it to the recipient that exists
    // (the job's lane EM, else the owner surface) and carry on: the waiters below are their own
    // recipients and are still raised.
    if (!submitterLive) await escalateConflict(root, jobId, { why: 'target_gone', job });
    let watched = true;
    if (submitterLive) {
      try {
        // The live lock OR the watcher's delivered marker for this exact state. The
        // lock alone stopped being the answer the moment the watcher started exiting after it
        // delivered (a repeated landing must not be announced twice).
        watched = (await watchedOrDelivered(root, jobId, session, state, { hasLiveWatcher, landingDeliveredState })) === true;
      } catch (error) {
        // REPORT: a watcher lock we cannot read is treated as "watched" — the watcher delivers the
        // outcome within 5 s, and a double delivery is worse than a late one.
        console.error('[program-events] attention watcher read failed:', (error && error.message) || error);
        return [];
      }
    }
    const at = nowMs();
    const nextStep = state === 'landed' ? 'continue your plan for the landed work.' : `land inspect ${jobId}`;
    const outcome = `Landing job ${jobId} (${job.branch || ''}) ${state}${job.reason ? `: ${job.reason}` : ''}`;
    const records = [];
    // A live watcher suppresses ONLY the submitter's notice — the waiter never has a watcher for
    // someone else's job, so nothing suppresses a waiter.
    if (submitterLive && !watched) {
      records.push(buildAttention({
        session,
        source: 'landing',
        item: jobId,
        reason: `outcome:${state}`,
        cause: job.tip || null,
        detail: `${outcome}.`,
        next_step: nextStep,
        now: at,
      }));
    }
    for (const waiterSession of liveOthers) {
      records.push(buildAttention({
        session: waiterSession,
        source: 'landing',
        item: jobId,
        reason: `outcome:${state}`,
        cause: job.tip || null,
        detail: `${outcome} — submitted by session ${session.slice(0, 8)};`
          + ' your report said you were waiting on it.',
        next_step: nextStep,
        now: at,
      }));
    }
    return records;
  }

  // `codeRedAttentions` — one attention per member/culprit submitter, reason
  // `landing:code_red` — is DELETED here, together with its `<root>/fix-requests` mtime map and its
  // call site in sweepLandingAttention. A code red reaches the OWNER (the push in
  // lib/landing-fix-sessions.js) and `land status`; it never reaches a member's session.

  /** (1) the holder's own notice — raised only while it is still current — + (2) the
   *  outcomes, for one job file.
   *
   *  A HOLD whose holder refused to address its session because the job was FORWARDED
   *  (`job.attention === null`, `job.hold.escalate.why === 'submitter_not_local'`) still gets its ONE
   *  notice here when the forwarding box is one of THIS machine's own ids — the same-machine mirror
   *  case the incident was. The notice is rebuilt with the holder's own builder (`holdNoticeOf`) and so
   *  carries the same deterministic id: one notice per hold, never one per sweep. */
  async function attentionsForJob(root, job, selfBoxIds = null) {
    const raised = [];
    const notice = job.attention;
    if (notice && notice.session && notice.id && storedAttentionIsCurrent(job, notice, startedAtMs)) {
      const id = await raiseOnce(notice);
      if (id !== null) raised.push(id);
    } else if (!notice && job.hold && job.hold.reason && forwardedFromOf(job)) {
      // Only a forwarded job can be in this state: the holder mints `attention` for every other one.
      const pos = await positionOf(root, job.id);
      const rebuilt = holdNoticeOf(job, { selfBoxIds, pos });
      if (rebuilt && storedAttentionIsCurrent(job, rebuilt, startedAtMs)) {
        const id = await raiseOnce(rebuilt);
        if (id !== null) raised.push(id);
      }
    } else if (!notice && remoteHoldOf(job) && !TERMINAL_STATES.includes(job.state)) {
      // The MIRROR's own job, whose work the INTEGRATOR has HELD. It carries no local
      // `job.hold` (the hold is not this box's to write) and, on the two-box topology, no reachable
      // notice — so this sweep is the one that tells the submitter. `remoteHoldNoticeOf` yields (`null`)
      // when the integrator is one of THIS machine's own boxes, because that box's own sweep already
      // raises the notice: one notice either way, never two.
      const pos = await positionOf(root, job.id);
      const rebuilt = remoteHoldNoticeOf(job, { selfBoxIds, pos });
      if (rebuilt && storedAttentionIsCurrent(job, rebuilt, startedAtMs)) {
        const id = await raiseOnce(rebuilt);
        if (id !== null) raised.push(id);
      }
    }
    const outcomes = await outcomeAttention(root, job, selfBoxIds);
    for (const record of Array.isArray(outcomes) ? outcomes : []) {
      const id = await raiseOnce(record);
      if (id !== null) raised.push(id);
    }
    return raised;
  }

  /** The 1-based place of `id` in `<root>/queue.json`'s order, or `'?'` — `positionInOrder`'s own
   *  fallback, read the async way (the sweep never blocks CTM's main thread on fs). */
  async function positionOf(root, id) {
    let order;
    try {
      order = await readQueueOrder(root);
    } catch (error) {
      // REPORT: an unreadable order is only the notice's position, never the notice; `'?'` says so.
      console.error('[program-events] queue order read failed:', (error && error.message) || error);
      return '?';
    }
    const index = Array.isArray(order) ? order.indexOf(String(id)) : -1;
    return index === -1 ? '?' : index + 1;
  }

  /**
   * The operational tripwire this sweep never had — `roots=0` WHILE sessions carry a cwd is a
   * wiring fault (the earlier sweep took its session list off `S`, which has no such member, so it saw zero
   * roots on every tick for days while the queue held jobs). Exactly one line per sweeps instance,
   * after the first pass that ran to completion; a roots read that failed logs nothing this pass.
   */
  function logFirstPass(rootCount, jobFileCount) {
    if (rootsLogged) return;
    rootsLogged = true;
    const line = `[program-events] landing sweep roots=${rootCount} jobs=${jobFileCount}`;
    if (rootCount === 0) {
      let withCwd = 0;
      try {
        withCwd = Number(sessionsWithCwd()) || 0;
      } catch {
        /* expected: the cwd count is a diagnostic — an unreadable one reads as 0 (log, not warn)
           rather than breaking the pass that produced the line */
      }
      if (withCwd > 0) {
        console.warn(line);
        return;
      }
    }
    console.log(line);
  }

  /**
   * Read the CHANGED job files of every landing root and raise what the holders wrote.
   * @returns {Promise<number[]>} the event ids enqueued by this pass
   */
  async function sweepLandingAttention() {
    if (!router) return [];
    const raised = [];
    // A NEW pass, a NEW box-id fact — the session list moves at runtime, so the union is
    // recomputed here (lazily) rather than reused from the previous tick.
    selfBoxIdsCache = null;
    let jobFileCount = 0;
    let roots;
    try {
      roots = asRoots(await listLandingRoots());
    } catch (error) {
      // REPORT: the root list is a discovery step — a git/fs failure loses this tick's notices, not
      // the record (each one is still in its job file), so the next tick finds them again.
      console.error('[program-events] landing roots read failed:', (error && error.message) || error);
      return raised;
    }
    for (const root of roots) {
      const jobsDir = path.join(root, 'jobs');
      let dirStat;
      try {
        dirStat = await fs.promises.stat(jobsDir);
      } catch {
        /* expected: a repository that never submitted a job has no jobs directory — nothing to watch */
        continue;
      }
      if (!dirStat.isDirectory()) { parkCandidates.delete(root); escalation.forgetRoot(root); continue; }
      const seen = rootState.get(root) || null;
      const candidates = parkCandidates.get(root) || new Map();
      parkCandidates.set(root, candidates);
      // The fast path: an untouched directory cannot contain a changed file, so no readdir at all. The
      // Parking pass below still runs — it is pure in-memory until a hold has really expired.
      if (!seen || seen.dirMtimeMs !== dirStat.mtimeMs) {
        let names;
        try {
          names = await fs.promises.readdir(jobsDir);
        } catch (error) {
          // REPORT: a directory that vanished between the stat and the readdir is a normal race with a
          // queue cleanup; the next tick re-stats it.
          console.error('[program-events] jobs dir read failed:', (error && error.message) || error);
          continue;
        }
        const nextFiles = new Map();
        for (const name of names) {
          if (!name.endsWith('.json')) continue;
          jobFileCount += 1;
          let fileStat;
          try {
            fileStat = await fs.promises.stat(path.join(jobsDir, name));
          } catch {
            /* expected: a job file removed between the readdir and the stat — nothing to read */
            continue;
          }
          nextFiles.set(name, fileStat.mtimeMs);
          const watermark = seen ? seen.files.get(name) : undefined;
          if (watermark !== undefined && fileStat.mtimeMs <= watermark) continue; // unchanged file
          const job = await readJobAsync(root, name);
          if (!job) continue; // expected: a torn read or a malformed file — the next tick re-reads it
          // The box-id fact, for a job that was forwarded here. Read LAZILY (only a
          // forwarded job can be held without a local notice) and memoized for THIS pass, so a box with
          // no forwarded job never asks and a later tick re-reads the moved session list. `null` is
          // "no fact" — today's answer.
          const selfBoxIds = (forwardedFromOf(job) || remoteHoldOf(job)) ? await selfBoxIdsNow() : null;
          // This is also where the conflict-hold census is kept current — the job file is
          // already in hand, so the pass costs no extra read.
          rememberConflictHold(candidates, job);
          // And the non-terminal census, from the same read — `fileStat.mtimeMs` is the
          // fallback age for a record that names no time at all. The census records the fact's
          // locality verdict (the entry's `local` field) from the same ids, so a job forwarded from this machine's own mirror
          // is not escalated as `submitter_not_local` while its notice is raised locally.
          escalation.rememberStaleJob(root, job, fileStat.mtimeMs, selfBoxIds);
          try {
            raised.push(...(await attentionsForJob(root, job, selfBoxIds)));
          } catch (error) {
            // REPORT: one unreadable job must not stop the root's other notices; the watermark has not
            // moved past this file, so the next pass retries it.
            console.error('[program-events] attention for job failed:', (error && error.message) || error);
          }
        }
        // Watermarks move only once the root's WHOLE pass completed.
        rootState.set(root, { dirMtimeMs: dirStat.mtimeMs, files: nextFiles });
      }
      // The expiry — for every root, on every pass, hold or no hold escalation,
      // live session or not, runner or not.
      raised.push(...(await parkExpiredConflicts(root, candidates)));
      // And the general bound — the case the parking pass cannot see, because it is not
      // about a hold at all (a job that never held: `queued`, or `in_progress` under a live runner).
      raised.push(...(await escalation.staleJobPass(root)));
    }
    logFirstPass(roots.length, jobFileCount);
    return raised;
  }

  /**
   * Park every conflict hold that has gone unacted for `conflictParkMs()`, and
   * tell its submitter ONCE.
   *
   * `candidates` is `root`'s conflict-hold census (id → the epoch ms its conflict started), and it is
   * the ONLY input: an attention row, a live session, an escalation mark and a runner lease are all
   * irrelevant, because the case this exists for is a job nobody has looked at for a day.
   *
   * @returns {Promise<number[]>} the event ids enqueued by this pass
   */
  async function parkExpiredConflicts(root, candidates) {
    const raised = [];
    // An absent writer (a box without the module) skips the pass rather than throwing.
    if (!parkConflictHoldAsync || !candidates || candidates.size === 0) return raised;
    const parkMs = conflictParkMs();
    if (parkMs <= 0) return raised; // 0 = OFF: today's behaviour, a hold is never auto-cancelled
    const at = nowMs();
    for (const [jobId, firstSinceMs] of [...candidates]) {
      if (!Number.isFinite(firstSinceMs)) continue;
      const ageMs = at - firstSinceMs;
      // ("Attempt the verdict first; hold
      // only on failure"). BEFORE the park, on the very candidates the park was already reading — and
      // only while the job is still INSIDE the park bound — spend the hold on an ATTEMPT: the queue
      // resolves its own conflict inside a bound instead of sitting on it until the 24 h park.
      // `resolveHeldConflict` owns the order (flag → pending → bound-from-firstAttempt → attempt); this
      // loop owns what the queue DOES with the verdict — an escalation is delivered, a resolution is the
      // queue's own new job, and a fix request is the fixer's; nothing else happens here, because the
      // queued resolve job, the next tick's attempt, or the bound is what moves the hold.
      //
      // WHY NOT ALSO PAST THE PARK BOUND: a job at `ageMs >= parkMs` is leaving the queue in this same
      // pass, and that departure is the notice (the park's own `submitter_not_local` escalation, or the
      // parked-conflict attention row). Escalating the same job a second time in that pass would raise two
      // alarms for one outcome and spend the once-only `hold.escalated` guard on the wrong one — so the
      // Bound is the verdict for a hold that is STILL held, and the park below stays byte-for-byte
      // what the parking writer wrote ("keep the park").
      if (ageMs < parkMs) {
        const held = await readJobAsync(root, `${jobId}.json`);
        // The bound clocks from the FIRST ATTEMPT, never from the hold's age — a hold
        // that has never been attempted carries no `firstAttemptAt` and is attempted whatever its age.
        // The reader is the hold writer's own (`lib/landing/queue-holds.js#conflictFirstAttempt`), so the
        // sweep and the resolver cannot disagree about the clock.
        const firstAttempt = conflictFirstAttempt(held);
        const firstAttemptMs = firstAttempt === null ? null : Date.parse(firstAttempt);
        const attempt = await resolveHeldConflict({
          root, cwd: workdirForJob(held), job: held, jobId, at,
          firstAttemptAtMs: Number.isFinite(firstAttemptMs) ? firstAttemptMs : null,
        });
        if (attempt.action === 'escalate') {
          // HANDLE: the escalation is this verdict's whole point. The escalation unit owns delivery and
          // its own retry (and the hold's per-REASON record is its once-only guard), so
          // a failure here is not this pass's to re-raise — one job never blocks the queue (isolation).
          // Passing the held record through is what lets the resolver's own reason be recorded
          // even when a different pass already stamped `hold.escalated`.
          await escalateConflict(root, jobId, { why: attempt.why, job: held });
        }
        // `resolved`/`regenerated`: the queue made the commit itself and submitted it as a
        // `kind:"resolve"` job — the job is on its way and what lands it releases the hold, so this pass is
        // done with it. `fixer`/`none`: "hold only on failure" — the hold stays, the next tick tries
        // again (or the bound escalates it, as `escalate` above just did). Neither needs the park.
        continue;
      }
      let parked;
      try {
        parked = await parkConflictHoldAsync(root, jobId, { why: 'conflict_expired', now: at });
      } catch (error) {
        // REPORT: the park is the whole point of the pass — a failed write keeps the candidate, so the
        // next tick tries again (the hold is still there, and nothing was lost).
        console.error('[program-events] parkConflictHold failed:', (error && error.message) || error);
        continue;
      }
      candidates.delete(jobId);
      // A writer that answers with anything but a parked record (the job already left, or moved to a
      // different hold reason) has nothing to announce.
      if (!parked || parked.state !== PARKED_STATE || !parked.parked) continue;
      const session = parked.submittedBy && parked.submittedBy.session ? String(parked.submittedBy.session) : '';
      // No submitter session ⇒ the park still happened (that is the queue's state), but there is
      // nobody to tell — exactly as a hold with no session raises no notice.
      if (!session) continue;
      // The same locality test the hold raiser makes (lib/landing/queue-holds.js
      // #noticeTargetIsLocal) — the park is still the queue's state, but the escalation is the notice.
      // And the same fact, read the same lazy way, so a job forwarded from this
      // machine's own mirror parks into a LOCAL notice rather than an off-box escalation.
      const parkedBoxIds = forwardedFromOf(parked) ? await selfBoxIdsNow() : null;
      if (!noticeTargetIsLocal(parked, parkedBoxIds)) { await escalateConflict(root, jobId, { why: 'submitter_not_local', job: parked }); continue; }
      const record = buildAttention({
        session,
        source: 'landing',
        item: jobId,
        reason: PARKED_CONFLICT_REASON,
        // The job id alone is the cause — the park happens once per job, so the id is what makes
        // the notice id deterministic (a 2 s tick re-raises nothing).
        cause: jobId,
        detail: parkedConflictDetail(parked),
        next_step: `merge ${parked.target || 'main'} into ${parked.branch}, resolve, and land submit (a new job)`,
        now: at,
      });
      const id = await raiseOnce(record);
      if (id !== null) raised.push(id);
    }
    return raised;
  }

  /**
   * The job file for one job id, across the landing roots (the deadline sweep's own lookup).
   *
   * `ctx` carries the SWEEP's own state — ONE `listLandingRoots()` walk and a
   * per-(root, job file) read cache — so a sweep whose rows name the same job (or a few jobs) pays one
   * root walk and one read per (root, job) rather than re-walking and re-reading per row. The cache is
   * per SWEEP, never cross-sweep: a job file changes between ticks and must be re-read then.
   * @param {string} jobId
   * @param {{roots: string[]|null, rootsRead: boolean, cache: Map<string, object|null>}} ctx
   * @returns {Promise<{root:string, job:object}|null>}
   */
  async function findJob(jobId, ctx) {
    if (!ctx.rootsRead) {
      ctx.rootsRead = true;
      try {
        ctx.roots = asRoots(await listLandingRoots());
      } catch {
        ctx.roots = null; // expected: no readable root list means no job to look up (nothing to escalate)
      }
    }
    for (const root of ctx.roots || []) {
      const key = `${root}\u0000${jobId}.json`;
      let job = ctx.cache.get(key);
      if (job === undefined) {
        job = await readJobAsync(root, `${jobId}.json`);
        ctx.cache.set(key, job); // a miss is cached too, so a repeated row is not re-read
      }
      if (job) return { root, job };
    }
    return null;
  }

  // The mark-only escalation that used to live here — `markHoldEscalated` and nothing
  // else — is GONE. It is what left the incident with a hold flagged `escalated` and a `target_gone`
  // row the deadline sweep then skipped, i.e. an escalation delivered to nobody. The calls below now go
  // through `escalateConflict` (createLandingEscalation above): mark AND deliver.

  /** Is this target live ENOUGH to be sent a notice? See sweepAttentionDeadlines' docblock.
   *  @returns {Promise<boolean>} */
  async function targetIsLive(id) {
    const session = id === undefined || id === null ? '' : String(id);
    if (!session) return false;
    try {
      return (await isSessionLive(session)) === true;
    } catch (error) {
      // REPORT: an unreadable liveness verdict re-raises nothing for this row — the hold it was about to
      // announce is already marked escalated, and the next tick reads the same row set again.
      console.error('[program-events] attention liveness read failed:', (error && error.message) || error);
      return false;
    }
  }

  /**
   * A delivered, unacted landing hold past the deadline is escalated and re-delivered once; a
   * `target_gone` row escalates the hold with its own reason. Nothing is auto-cancelled.
   *
   * The re-delivery is for a session that can still act on the hold. Only an
   * explicit `true` counts as live and an unreadable verdict is REPORTED and answers false, so a target
   * the platform calls dead is never sent a second notice for the same hold.
   * @returns {Promise<number[]>} the event ids enqueued by this pass
   */
  async function sweepAttentionDeadlines() {
    if (!router || typeof router.attentionRows !== 'function') return [];
    const raised = [];
    let rows;
    try {
      rows = router.attentionRows();
    } catch (error) {
      // REPORT: an unreadable row set loses this tick's escalation, not the hold.
      console.error('[program-events] attention rows read failed:', (error && error.message) || error);
      return raised;
    }
    const at = nowMs();
    // The sweep's ONE root walk + per-(root, job) read cache — hoisted OUT of the
    // per-row loop below, which used to re-walk the roots and re-read job files for every landing row.
    const lookup = { roots: null, rootsRead: false, cache: new Map() };
    for (const row of Array.isArray(rows) ? rows : []) {
      const payload = row && row.payload && typeof row.payload === 'object' ? row.payload : {};
      if (String(payload.source || '') !== 'landing') continue;
      const jobId = String(payload.item || '');
      if (!jobId) continue;
      const state = String(row.state || '');
      const deliveredAt = Number(row.deliveredAtMs);
      const unacted = state === 'delivered' && Number.isFinite(deliveredAt) && deliveredAt > 0
        && at - deliveredAt >= ATTENTION_ACT_DEADLINE_MS;
      const gone = state === 'target_gone';
      if (!unacted && !gone) continue;
      const found = await findJob(jobId, lookup);
      if (!found) continue;
      const hold = found.job.hold;
      if (!hold || String(hold.attention_id || '') !== String(payload.id || '')) continue;
      if (hold.escalated) continue; // Escalated once, never repeatedly
      // The escalation DELIVERS now (`escalateConflict` — lane EM or owner surface),
      // so the `target_gone` branch below is no longer the end of the story: it is a delivered notice,
      // not a private flag. The job is in hand, so the escalation needs no second read.
      const why = gone ? 'target_gone' : 'unacted';
      if (!(await escalateConflict(found.root, jobId, { why, job: found.job }))) continue;
      if (!unacted) continue; // target_gone is the escalation; there is no session left to re-deliver to
      // The re-raise is for a session that can still act on the hold, so a target the
      // platform does not call live gets the escalation and NOT a second notice. An unreadable verdict is
      // not a live one: REPORT it and re-raise nothing (the hold is already marked escalated).
      if (!(await targetIsLive(payload.session))) continue;
      const record = buildAttention({
        session: payload.session,
        source: payload.source,
        item: payload.item,
        reason: payload.reason,
        detail: payload.detail,
        next_step: payload.next_step,
        continues_when: payload.continues_when,
        cause: `${payload.cause || ''}:escalated`,
        now: at,
      });
      const id = await raiseOnce(record);
      if (id !== null) raised.push(id);
    }
    return raised;
  }

  // `escalateConflict` is exported for the callers that already KNOW the job is
  // unaddressable — it is the one delivery path (lane EM, else owner surface), so a second copy of it
  // would be a forbidden third channel.
  return { sweepLandingAttention, sweepAttentionDeadlines, escalateConflict };
}

/**
 * The production `waitersOf` — every LOCAL
 * (`machine_id` empty), un-ended program lane of an un-ended program whose NEWEST report names `jobId`
 * as the landing job it waits on. "Names it" is the SAME rule the watchdog counts a wait with
 * (lib/program/watchdog.js#landingJobIdOf), passed IN rather than required:
 *
 *   watchdog.js requires lib/program/events.js, events.js requires THIS module, so a require of
 *   watchdog from here would close a lib/** require cycle and tools/dependency-lint.js's cycle baseline
 *   is 0 (tools/dependency-lint.js --report: `lib/program/watchdog.js -> lib/program/attention-sweeps.js
 *   -> lib/program/events.js`). The wiring (lib/program/events-wiring.js) already reaches watchdog.js
 *   acyclically, so it hands the rule in — one copy of the rule, no cycle.
 *
 * Never throws: an unreadable store (or a missing rule) answers [] and is REPORTED — the 2 s tick
 * re-reads the same job file, so the waiter is late by a tick, never lost.
 * @param {object|Function} getDb the program-domain handle, or a getter for it
 * @param {Function} landingJobIdOf (lane, reports) => string|null — watchdog.js's own rule
 * @returns {(jobId: string) => Promise<string[]>} the waiting session ids (deduped, submitter included)
 */
function createWaitersOf(getDb, landingJobIdOf) {
  const handle = typeof getDb === 'function' ? getDb : () => getDb;
  const idOf = typeof landingJobIdOf === 'function' ? landingJobIdOf : null;

  return async function waitersOf(jobId) {
    const wanted = jobId === undefined || jobId === null ? '' : String(jobId);
    if (!wanted || !idOf) return [];
    const waiters = [];
    const seen = new Set();
    try {
      const db = handle();
      if (!db || typeof db.prepare !== 'function') return [];
      // `state <> 'ended'` rather than `ended_json IS NULL`: `programs.state` is the CHECKed truth
      // ('active'|'paused'|'ended') and the one a program end sets; `ended_json` is only an ensure-only
      // extra column (lib/migrations/v66-program-peer.js), so a handle that never ran that guard would
      // fail the query and this reader would answer [] for everyone. Ended is out; paused/active are
      // both "un-ended".
      const programIds = db.prepare("SELECT id FROM programs WHERE state <> 'ended'").all()
        .map((row) => String(row.id));
      for (const programId of programIds) {
        for (const lane of listLanes(db, programId)) {
          if (!lane || lane.machineId !== '' || lane.ended || !lane.ctmSessionId) continue;
          if (seen.has(lane.ctmSessionId)) continue;
          if (idOf(lane, latestReports(db, lane.ticketId, 1)) !== wanted) continue;
          seen.add(lane.ctmSessionId);
          waiters.push(lane.ctmSessionId);
        }
      }
    } catch (error) {
      // REPORT: a store failure (no programs table yet, a hand-broken row) means "no waiter this
      // tick", never a failed sweep; the next tick re-reads the same job file.
      console.error('[program-events] waiters read failed:', (error && error.message) || error);
      return [];
    }
    return waiters;
  };
}

/**
 * The landing readers production wires — and the ONLY helpers that touch `fs` and git, kept
 * here so lib/program/events-wiring.js stays a wiring file.
 *
 * The session list is an EXPLICIT
 * dependency, `deps.listSessions`. Production passes `require('../../server-state').listSessions`
 * (lib/program/events-wiring.js). A missing one is a WIRING ERROR and throws at construction: the
 * previous `typeof listSessions === 'function' ? listSessions() : []` fallback (where `listSessions`
 * came off `S`) is exactly how this sweep stayed dead in production for days — `S` has no such member
 * (server/init/02.js sets S.sessions / S.sessionEvents / S.getSession / S.requireSession only), so
 * every 2 s tick read zero roots and the database held zero landing attention rows, ever. No silent `[]`.
 *
 * `execFile('git', ...)` (never lib/landing/git.js#commonDir, which spawns synchronously and would
 * block CTM's main thread): resolved per cwd and cached FOREVER, failures as null, because a
 * repository's common dir cannot change while the process runs.
 *
 * @param {object} S     the server handles the liveness rule reads: getSession(id) (unchanged)
 * @param {object} deps
 * @param {Function} deps.listSessions  REQUIRED: () => session[] (the server-state accessor)
 * @param {Function} [deps.now]  the clock `listLandingRoots`' jobs-dir TTL reads (default Date.now)
 * @throws {TypeError} when deps.listSessions is not a function
 */
function createLandingReads(S = {}, deps = {}) {
  const listSessions = deps.listSessions;
  if (typeof listSessions !== 'function') {
    throw new TypeError('createLandingReads: listSessions must be a function');
  }
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const commonDirCache = new Map();
  // Cwd (absolute) -> this box's `landing.boxId` for the clone at that cwd. Memoized forever,
  // exactly like `commonDirCache`: the id is written by `land integrator identify` and never changes
  // under a running process.
  const boxIdCache = new Map();
  // landingRoot -> { exists, at }. Per reader instance (one per CTM process, built by
  // lib/program/events-wiring.js), so its TTL clock is the instance's own `now`.
  const jobsDirCache = new Map();

  async function commonDirFor(cwd) {
    const key = path.resolve(String(cwd));
    if (commonDirCache.has(key)) return commonDirCache.get(key);
    let value = null;
    try {
      const result = await execFileAsync('git', ['-C', key, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
      });
      const stdout = result && typeof result === 'object' ? result.stdout : result;
      const out = String(stdout || '').trim();
      value = out ? path.resolve(out) : null;
    } catch {
      /* expected: a cwd that is not (yet) a repository, or a git that cannot answer — cached as null
         so a broken cwd is not re-spawned on every 2 s tick */
      value = null;
    }
    commonDirCache.set(key, value);
    return value;
  }

  /**
   * Every distinct `<git common dir>/landing` whose `jobs` directory exists.
   *
   * Sessions
   * overwhelmingly share one to three common dirs, but this ran one `fs.promises.access` per session per
   * 2 s drain — 7.5 s of one box's 90 s profile. The result is therefore keyed by the landing root (the
   * common dir's own output, already memoized forever by `commonDirFor`) and kept for
   * JOBS_DIR_TTL_MS: a `jobs` directory appears or disappears on the scale of a job submission, not a
   * tick, and a root that exists is not re-`access`ed on every pass.
   *
   * The session
   * loop below still `await`ed `commonDirFor` once per SESSION — 2.1 s inclusive per 90 s of one box's
   * profile, most of it the await chain itself (713 ms self), because `commonDirFor` is memoized
   * forever and every one of those awaits still cost a microtask turn to reach a cache hit. The loop
   * now resolves each session's cache KEY synchronously and only the DISTINCT keys that are not cached
   * cost an await, so a warm cache resolves the whole list without suspending and the work is
   * O(distinct cwds) — one pass, not one pass per session.
   */
  async function listLandingRoots() {
    const sessions = listSessions();
    const dirs = new Set();
    const misses = new Set();
    for (const session of Array.isArray(sessions) ? sessions : []) {
      if (!session || !session.cwd) continue;
      const key = path.resolve(String(session.cwd));
      if (commonDirCache.has(key)) {
        const cached = commonDirCache.get(key);
        if (cached) dirs.add(cached);
        continue;
      }
      misses.add(key);
    }
    for (const key of misses) {
      const dir = await commonDirFor(key);
      if (dir) dirs.add(dir);
    }
    const roots = new Set();
    const t = Number(now());
    for (const dir of dirs) {
      const root = path.join(dir, 'landing');
      const hit = jobsDirCache.get(root);
      if (hit && t - hit.at < JOBS_DIR_TTL_MS) {
        if (hit.exists) roots.add(root);
        continue;
      }
      let exists = true;
      try {
        await fs.promises.access(path.join(root, 'jobs'));
      } catch {
        /* expected: a repository that never submitted a job has no jobs directory — not a root */
        exists = false;
      }
      jobsDirCache.set(root, { exists, at: t });
      if (exists) roots.add(root);
    }
    return [...roots];
  }

  async function readJobAsync(root, file) {
    try {
      const parsed = JSON.parse(await fs.promises.readFile(path.join(root, 'jobs', String(file)), 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      /* expected: a torn read (the queue writes through an atomic rename), a removal race, or a
         malformed file — all of them mean "no job this tick", never a failed sweep */
      return null;
    }
  }

  async function hasLiveWatcher(root, jobId, sessionId) {
    const lock = path.join(root, 'watchers', `${jobId}.${String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')}.pid`);
    let text;
    try {
      text = await fs.promises.readFile(lock, 'utf8');
    } catch {
      /* expected: no watcher lock for this (job, session) — the common case for a backgrounded or
         Codex submit, which is exactly who the freshness cut-off exists for */
      return false;
    }
    // The lock BODY and its liveness rule live with the watcher that writes them, so the
    // writer and this reader can never disagree about the format. Required lazily, like the queue
    // reader at the bottom of this file: lib/landing/rewake-watch.js is not needed until a lock exists.
    const { parseLockBody, lockHolderAlive } = require('../landing/rewake-watch');
    return await lockHolderAlive(parseLockBody(text), { isPidAlive: pidAliveAllowingEperm });
  }

  function isSessionLive(id) {
    const session = typeof S.getSession === 'function' ? S.getSession(String(id)) : null;
    return Boolean(session) && session.status !== 'exited' && session.status !== 'closed';
  }

  /**
   * THIS MACHINE'S OWN landing box ids — the fact that decides whether a FORWARDED
   * job's submitter session is actually local (a mirror on this box forwarding to an integrator on this
   * box). Every clone a session here works in is read with the existing async box-id helper
   * (`lib/program/hold-propagate.js#localBoxId`, i.e. local git config `landing.boxId` — one child per
   * distinct cwd, memoized forever like `commonDirFor`), and the union is the answer: a worktree shares
   * its clone's id, so a session in `~/src/<repo>/.claude/worktrees/...` reports `~/src/<repo>`'s id.
   *
   * The helper is required LAZILY: a sweep that is never handed a forwarded job must not load the
   * forward/transport tree at all, and a test's scratch cwd simply answers `''`.
   *
   * @returns {Promise<string[]>} the distinct ids, `[]` when nothing can be read (never a throw)
   */
  async function localBoxIds() {
    const ids = new Set();
    let sessions;
    try {
      sessions = listSessions();
    } catch (error) {
      // REPORT via `[]`: an unreadable session list leaves the caller at today's answer (a forwarded
      // job is not local); the next pass asks again.
      console.error('[program-events] session list read failed:', (error && error.message) || error);
      return [];
    }
    const { localBoxId } = require('./hold-propagate');
    for (const session of Array.isArray(sessions) ? sessions : []) {
      if (!session || !session.cwd) continue;
      const key = path.resolve(String(session.cwd));
      if (!boxIdCache.has(key)) {
        try {
          boxIdCache.set(key, await localBoxId(key));
        } catch (error) {
          // REPORT via `''`: a cwd whose box id cannot be read contributes none — it must not pretend
          // to own the forwarding box, and it must not stop the ids that can be read.
          console.error('[program-events] landing box id read failed:', (error && error.message) || error);
          boxIdCache.set(key, '');
        }
      }
      const id = boxIdCache.get(key);
      if (id) ids.add(id);
    }
    return [...ids];
  }

  /**
   * `<root>/queue.json`'s `order`, for a rebuilt notice's position sentence. Async and
   * best-effort — a queue file mid-rename, absent or malformed is `null`, which the caller renders the
   * way `positionInOrder` renders a job the order does not name (`'?'`).
   */
  async function readQueueOrder(root) {
    try {
      const parsed = JSON.parse(await fs.promises.readFile(path.join(root, 'queue.json'), 'utf8'));
      return Array.isArray(parsed && parsed.order) ? parsed.order : null;
    } catch {
      /* expected: no readable queue file this tick — the notice's position is unknown, not the notice */
      return null;
    }
  }

  /** How many sessions carry a non-empty `cwd` — the tripwire's "roots=0 but sessions exist". */
  function sessionsWithCwd() {
    const sessions = listSessions();
    return (Array.isArray(sessions) ? sessions : []).filter((session) => session && session.cwd).length;
  }

  // The watcher's delivered marker, read through the watcher's OWN exported reader so
  // the sweep and the writer can never disagree about the path or the shape. Production wires this
  // in through the spread in lib/program/events-wiring.js; the default inside createAttentionSweeps
  // is the same function, so a sweep built without it (the unit tests) still reads markers.
  const landingDeliveredState = readLandingDeliveredState;

  return { listLandingRoots, readJobAsync, hasLiveWatcher, isSessionLive, sessionsWithCwd, landingDeliveredState, localBoxIds, readQueueOrder };
}

/** The escalation writer, if this machine has it yet — undefined otherwise (never a throw).
 *  The NON-BLOCKING (`Async`) sibling, so the CTM main thread never sleeps on the queue mutex. */
function loadMarkHoldEscalated() {
  try {
    const mod = require('../landing/queue');
    return typeof mod.markHoldEscalatedAsync === 'function' ? mod.markHoldEscalatedAsync : undefined;
  } catch {
    /* expected: lib/landing/queue-holds.js may not exist yet; until then the deadline sweep runs
       without escalation (the marking is inert, nothing else changes) */
    return undefined;
  }
}

/** The parking writer, read the same way — undefined on a box without it (never a throw).
 *  The NON-BLOCKING (`Async`) sibling, so the CTM main thread never sleeps on the queue mutex. */
function loadParkConflictHold() {
  try {
    const mod = require('../landing/queue');
    return typeof mod.parkConflictHoldAsync === 'function' ? mod.parkConflictHoldAsync : undefined;
  } catch {
    /* expected: lib/landing/queue-holds.js may not exist yet; until then the parking pass is inert
       (conflict holds keep today's behaviour: never auto-cancelled, only escalated) */
    return undefined;
  }
}

module.exports = {
  // `revertedNotice` is gone with the notice it built — the post-merge verdict lives on
  // the job record for `land status` / `land inspect` and reaches no session.
  createAttentionSweeps, createAttentionStore, createLandingReads, createWaitersOf,
  loadMarkHoldEscalated, loadParkConflictHold,
  storedAttentionIsCurrent, OUTCOME_FRESH_GRACE_MS, TERMINAL_STATES,
  // The submitter-notice gate (live lock OR the delivered marker for this same
  // state) and its default reader, exported for the tests and for a reader that needs the rule.
  watchedOrDelivered, readLandingDeliveredState,
  // The expiry rule and its one sentence (pure, exported for their unit tests).
  conflictParkMs, parkedPathSummary, parkedConflictDetail, PARKED_CONFLICT_REASON, PARKED_STATE,
  // The measured stale bound, the age reader it measures with, and the escalation's one
  // sentence — all pure, so a test (or a report) can pin the bound and the text without a sweep.
  STALE_JOB_MS, newestTimestampMs, escalationDetail,
  // The conflict pass, its once-only guard and the worktree reader — re-exported here
  // (they are lib/program/conflict-escalate.js's own, see the require above) so this module keeps the
  // single import surface its callers and tests already use.
  resolveHeldConflict, hasPendingResolve, workdirForJob,
};
