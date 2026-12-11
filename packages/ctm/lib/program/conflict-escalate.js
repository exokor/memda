'use strict';

// The CONFLICT half of
// lib/program/attention-sweeps.js, moved VERBATIM out of that file when it reached its own-line budget
// (1499 lines against the 1500-line ceiling; `tools/file-size-lint.js` fails the commit). The splitter
// (`node tools/split-file.js plan`) REFUSES this file — `createLandingReads` binds a local `S` that would
// capture its emitted state namespace — so the split is by hand, to the same shape the
// `lib/program/watchdog-*` splits use: nothing added, nothing removed, one coherent unit per file.
//
// It owns, UNCHANGED: the escalation unit (`createLandingEscalation` — raise only for a session
// THIS box owns, DELIVER to the lane EM or the owner surface, mark last) plus the pure readers and
// bounds it reads (`conflictParkMs`, `parkedPathSummary`, `parkedConflictDetail`, `escalationDetail`,
// `escalationAgeMs`, `STALE_JOB_MS`, `newestTimestampMs`, `PARKED_CONFLICT_REASON`).
// `lib/program/attention-sweeps.js` requires this module and re-exports every name it moved, so its
// own importers — and its tests — are unchanged by the split.
//
// It ALSO owns the resolution pass (`resolveHeldConflict` below): what the queue DOES about a conflict
// hold, as opposed to the hold itself, which stays the queue's state (lib/landing/queue-holds.js).

const fs = require('node:fs');
const path = require('node:path');

const { buildAttention, ATTENTION_ACT_DEADLINE_MS } = require('../attention');
const {
  formatAge, noticeTargetIsLocal, holdEscalatedFor, isRunnableJob,
} = require('../landing/queue-holds');
// The NON-BLOCKING hold writer — this module runs on the CTM main thread, so a landing-runner
// hold must never freeze the server's loop (see `lib/landing/state.js#withMutexAsync`).
const { TERMINAL_STATES, PARKED_STATE, holdJobAsync } = require('../landing/queue');
const {
  attemptConflictResolve, conflictEscalateMs, conflictResolveEnabled,
} = require('../landing/conflict-resolve');
const { createJsonDirCache } = require('../landing/json-dir-cache');

// ONE module-level cache over `<root>/jobs`. Each sweep pass calls
// `hasPendingResolve` once per held job; before this, EVERY call re-read and `JSON.parse`d EVERY job file
// (a large job directory — a JSON.parse per file dominated a profile). The cache `stat`-validates a name it
// already holds and re-reads only a file whose inode/mtime/size moved. It is NOT told any state is final:
// `blocked`/`parked_conflict` ARE terminal (`lib/landing/queue/init/01.js`) yet `recovery.js#recoverJob`
// moves them back to `queued` (`lib/landing/contained-settle.js#RECOVERABLE_STATES`), so a terminal job
// record can change and a "final" shortcut would return a stale answer.
const _jobsJsonCache = createJsonDirCache();

// The reason the parking notice carries, and the ceiling on how many
// conflicting paths its detail spells out (a conflict can name a whole generated file set).
const PARKED_CONFLICT_REASON = 'landing:parked_conflict';
const PARKED_DETAIL_PATH_MAX = 10;

// How long a conflict hold may go unacted before the job leaves the queue. Read PER PASS (the
// operator can retune a box without a restart): a finite non-negative integer wins, `0` is OFF
// (today's behaviour — a hold is never auto-cancelled), and anything unparseable falls back to the
// act deadline, which is what makes park and escalation line up on the same 24 h.
function conflictParkMs() {
  const raw = process.env.LAND_CONFLICT_PARK_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return ATTENTION_ACT_DEADLINE_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) return ATTENTION_ACT_DEADLINE_MS;
  return value;
}

// The paths a park names, bounded — the first `PARKED_DETAIL_PATH_MAX`, then how many more.
function parkedPathSummary(paths) {
  const list = (Array.isArray(paths) ? paths : []).map(String);
  const shown = list.slice(0, PARKED_DETAIL_PATH_MAX);
  const rest = list.length - shown.length;
  return `${shown.join(', ')}${rest > 0 ? ` (+${rest} more)` : ''}`;
}

// The ONE sentence a park raises. Pure, so the exact text is testable on its own.
function parkedConflictDetail(parked) {
  const facts = parked && parked.parked && typeof parked.parked === 'object' ? parked.parked : {};
  return `Landing job ${parked.id} (${parked.branch || ''}) was conflict-held for ${formatAge(facts.ageMs)}`
    + ` and has left the queue as ${PARKED_STATE}: it conflicts with ${parked.target || 'main'} on`
    + ` ${parkedPathSummary(facts.paths)}.`;
}

// The ONE sentence an escalation carries — what the job is, how long it has
// sat, and WHY this box could not tell the submitter itself (the incident's wordless `target_gone` said
// nothing). Pure, so the exact text is testable on its own.
function escalationDetail(record) {
  const why = String((record && record.why) || '');
  const reasonText = why === 'submitter_not_local'
    ? 'its submitter session is on another box, so this box must not raise the notice'
    : why === 'submitter_absent'
      ? 'its record names no submitter session, so there is nobody to raise a notice for'
      : why === 'stale'
        ? `it has not moved in ${formatAge(record && record.ageMs)}`
        : why === 'unacted'
          ? 'the hold it is under has not been acted on in a day'
          : why === 'conflict_unresolved'
            // The bound was reached and the queue could not resolve it itself —
            // said out loud, which is the whole difference from the silent re-attempt this replaces.
            ? `it has been conflict-held for ${formatAge(record && record.ageMs)} and the queue could not resolve it inside its bound`
            : 'its submitter session is gone';
  const paths = Array.isArray(record && record.paths) && record.paths.length
    ? ` on ${parkedPathSummary(record.paths)}`
    : '';
  // When the escalation is ABOUT a hold, name the hold FIRST. The reader must be told
  // why the job cannot move — not just why this box could not page the submitter. The incident's
  // wordless `target_gone` (a `revert_pending` job described only as "its submitter session is gone")
  // is never the whole sentence while there is a hold to name. The age is the record's own `ageMs`;
  // absent, the sentence simply does not claim one rather than printing the `?` a missing age renders.
  if (record && record.holdReason) {
    const age = record.ageMs === undefined || record.ageMs === null ? '' : ` for ${formatAge(record.ageMs)}`;
    return `Landing job ${record.jobId} (${record.branch || 'no branch'})`
      + ` is held by ${record.holdReason}${paths}${age}; ${reasonText}.`;
  }
  return `Landing job ${record && record.jobId} (${(record && record.branch) || 'no branch'})`
    + ` is ${(record && record.state) || 'in an unknown state'}${paths}: ${reasonText}.`;
}

// The lane slug an
// escalation suggests for the held job's branch — `merge-<branch>`, lowercased, every run of non
// `[a-z0-9-]` characters collapsed to one `-`, truncated so the WHOLE slug fits lane-create.js's own
// `^[a-z][a-z0-9-]{1,23}$` (24 chars), trailing `-` stripped. Pure, so the rule is testable on its own.
const MERGE_SLUG_MAX = 24;
function mergeSlugFor(branch) {
  const body = String(branch).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+/g, '-').replace(/^-+/, '');
  return `merge-${body.slice(0, MERGE_SLUG_MAX - 'merge-'.length)}`.replace(/-+$/, '');
}

// The ONE sentence an escalation to a lane EM carries on top of the escalation
// detail — the exact tool call that hands the held job to a lane, in the lane slug that job's branch
// derives. Rendered by lib/program/events-render.js's `lane.stage` line (its `payload.handover`).
function handoverLineFor(branch) {
  return `To hand it to a lane: memda_program_lane_create({ repo_root, adopt: { branch: "${String(branch)}" },`
    + ` slug: "${mergeSlugFor(branch)}" }).`;
}

// How long a job has sat still — `now` minus its newest readable timestamp, or
// `null` when the record names no time at all (the caller then says so rather than inventing an age).
function escalationAgeMs(job, at) {
  const newest = newestTimestampMs(job);
  if (newest === null) return null;
  return Math.max(0, Number(at) - newest);
}

// How long a landing job may sit in ANY
// non-terminal state before it is news. A job that has not moved in this long raises ONE attention for
// its submitter (or escalates, when this box cannot notify the submitter) — an attention is a notice,
// never a cancel, so a legitimately long gate is simply announced.
//
// MEASURED, not guessed: two independent readings over this box's own landing root
// (`<git-common-dir>/landing`) — the job records' `queued` → `landed` dwell and the transition
// log's completed non-terminal spells. The 360 min (6 h) bound sits above the observed p99, so it
// flags a stuck job, not a busy queue — about one spell in two hundred.
//
// Injected as `staleJobMs`; `0` (or a
// negative / unparseable value) turns the pass OFF, as `LAND_CONFLICT_PARK_MS=0` does for the parking
// pass — this pass adds no flag of its own (it raises no timeout).
const STALE_JOB_MS = 6 * 60 * 60 * 1000;

/**
 * The newest instant a job record can PROVE it moved — the maximum of the readable
 * values in its `timestamps` map (keyed by the state the job entered: `queued`, `started`, `gated`,
 * `landed`, `canceled`). `null` when not one value parses as a date: the case the caller must decide
 * about EXPLICITLY. The stale pass then ages the job from the job FILE's own mtime — the write that
 * produced the record — rather than skipping it for ever (a silent drop, the defect this pass exists to end)
 * or calling it infinitely old.
 */
function newestTimestampMs(job) {
  const timestamps = job && job.timestamps && typeof job.timestamps === 'object' ? job.timestamps : null;
  if (!timestamps) return null;
  let newest = null;
  for (const value of Object.values(timestamps)) {
    const at = Date.parse(String(value === undefined || value === null ? '' : value));
    if (Number.isFinite(at) && (newest === null || at > newest)) newest = at;
  }
  return newest;
}

// How long a
// `<git common dir>/landing` root's `jobs`-directory answer is reused. The 2 s drain must not re-`access`
// one root per session per pass; a jobs directory appears when a job is submitted, which is not a 2 s

/**
 * The
 * ESCALATION — the half the queue's own writer left out. The sweep used to MARK a hold escalated and
 * then SKIP the `target_gone` row outright ("there is no session left to re-deliver to"), so a card
 * could be addressed to a session on another machine, settle `target_gone` moments later,
 * and deliver an escalation to nobody. Three rules, in ONE unit so raiser and deliverer cannot drift:
 *   1. A notice is only raised for a session THIS box owns — `noticeTargetIsLocal`. A job whose
 *      submitter is elsewhere escalates instead of being addressed off-box.
 *   2. An escalation is DELIVERED: the job's lane EM through the stage-event seam
 *      (`router.enqueue({programId, target, kind:'lane.stage'})`, the mechanism
 *      lib/program/escalation.js:208-228 uses), else the owner surface through
 *      lib/landing-fix-sessions.js#createCodeRedNotifier. No third channel.
 *   3. DELIVERY FIRST, mark second: a mark written before an undeliverable escalation IS the
 *      incident's silent drop; this order leaves the escalation owed and retries it. The hold's own
 *      per-REASON escalation record (`hold.escalations[]`, read through
 *      lib/landing/queue-holds.js#holdEscalatedFor) is the durable once-only guard, the set below covers
 *      the jobs with no hold (an outcome, a stall).
 *
 * It also owns the census: `staleJobPass` is the level-triggered bound over the same job files, on
 * this sweep's cadence — a job in ANY non-terminal state whose newest stamp is older than
 * `STALE_JOB_MS` gets ONE notice (a local, live submitter) or an escalation (nobody to tell).
 *
 * deps: `router`, `readJobAsync`, `markHoldEscalated`, `nowMs`, `targetIsLive`, `raiseOnce` (from the
 * sweep) plus `laneOfJob`, `enqueueStageEvent`, `notifyOwnerConflict`, `staleJobMs`. Every one has a
 * default, and the defaults still DELIVER — to the owner surface.
 * @returns {{escalateConflict:Function, staleJobPass:Function, rememberStaleJob:Function, forgetRoot:Function}}
 */
function createLandingEscalation(deps = {}) {
  const router = deps.router && typeof deps.router === 'object' ? deps.router : null;
  const readJobAsync = typeof deps.readJobAsync === 'function' ? deps.readJobAsync : async () => null;
  // The local is named `Async` (the sync name is banned in this file) but the injected
  // dep KEY stays `markHoldEscalated`, so every existing test double is unchanged.
  const markHoldEscalatedAsync = typeof deps.markHoldEscalated === 'function' ? deps.markHoldEscalated : null;
  const targetIsLive = typeof deps.targetIsLive === 'function' ? deps.targetIsLive : async () => false;
  const raiseOnce = typeof deps.raiseOnce === 'function' ? deps.raiseOnce : async () => null;
  const nowMs = typeof deps.nowMs === 'function' ? deps.nowMs : () => Date.now();
  // `laneOfJob(jobId) => {programId, target}|null`: the lane that owns the job (its newest report names
  // it, the rule `waitersOf` reads). Default none — an escalation then takes the owner surface.
  const laneOfJob = typeof deps.laneOfJob === 'function' ? deps.laneOfJob : async () => null;
  const enqueueStageEvent = typeof deps.enqueueStageEvent === 'function' ? deps.enqueueStageEvent : null;
  const notifyOwnerConflict = typeof deps.notifyOwnerConflict === 'function' ? deps.notifyOwnerConflict : null;
  const staleJobMs = Number.isFinite(Number(deps.staleJobMs)) ? Number(deps.staleJobMs) : STALE_JOB_MS;
  // Delivered AT LEAST once, never exactly once. The hold's per-reason mark is the
  // durable guard; this set covers the jobs that have no hold to mark — and, being keyed per REASON, it
  // matches that guard's granularity exactly. Per instance: a restart may duplicate once, never flood.
  const deliveredEscalations = new Set();
  // The census: per root, every NON-TERMINAL job → what the pass needs to age and address it. Kept
  // ACROSS passes like the conflict census, so the idle jobs-directory fast path cannot hide a stall.
  const staleCandidates = new Map();

  // The reasons an escalation carries: `submitter_not_local` (a remote submitter),
  // `submitter_absent` (the record names none), `target_gone` (a local session that ended), `unacted`
  // (a delivered-but-unacted hold) and `stale` (a job that has sat still).
  // `conflict_unresolved` joins the list — the reason a conflict hold that the queue
  // could not resolve itself escalates with, at `LAND_CONFLICT_ESCALATE_MS`.
  const ESCALATION_WHYS = Object.freeze([
    'submitter_not_local', 'submitter_absent', 'target_gone', 'unacted', 'stale', 'conflict_unresolved',
    // A conflict hold the resolver could not even name paths for — nothing to ask a
    // fixer for, so the job escalates instead of silently sitting (see conflict-resolve.js#attemptConflictResolve).
    'no_conflict_paths',
  ]);

  /** The submitter session a notice would be addressed to, or '' (the read `sessionOf` makes in
   *  lib/landing/queue-holds.js — that module only writes, this one only delivers). */
  function submitterSessionOf(job) {
    const session = job && job.submittedBy && job.submittedBy.session ? job.submittedBy.session : '';
    return session ? String(session) : '';
  }

  /** The paths an escalation names: the live hold's, else the last archived hold's (a parked job). */
  function escalationPathsOf(job) {
    const hold = job && job.hold && typeof job.hold === 'object' ? job.hold : null;
    if (hold && Array.isArray(hold.paths)) return hold.paths.map(String);
    const history = job && Array.isArray(job.holdHistory) ? job.holdHistory : [];
    const last = history.length ? history[history.length - 1] : null;
    return last && Array.isArray(last.paths) ? last.paths.map(String) : [];
  }

  /** The lane arm: the injected seam, else escalation.js:208-228's own mechanism over this router. An
   *  unwired router THROWS rather than reporting a false success — the escalation stays owed. */
  async function deliverToLane(lane, record) {
    // A job with a branch carries the ONE call that hands it to a lane; a record
    // naming no branch (or a non-string one) carries nothing, so no slug is invented for a job nobody
    // can re-create.
    const handover = typeof record.branch === 'string' && record.branch ? handoverLineFor(record.branch) : null;
    if (enqueueStageEvent) {
      await enqueueStageEvent(lane, { kind: 'landing_escalation', ...record, ...(handover ? { handover } : {}) });
      return;
    }
    const programId = lane && lane.programId ? String(lane.programId) : '';
    const target = lane && lane.target ? String(lane.target) : '';
    if (!programId || !target) throw new Error('the lane names no EM session to escalate to');
    if (!router || typeof router.enqueue !== 'function') throw new Error('no program router is wired');
    await router.enqueue({
      programId,
      target,
      kind: 'lane.stage',
      payload: {
        reason: 'landing_escalation',
        why: record.why,
        jobId: record.jobId,
        state: record.state,
        branch: record.branch,
        paths: record.paths,
        detail: escalationDetail(record),
        ...(handover ? { handover } : {}),
      },
    });
  }

  /** The owner arm's default: the notifier the red fixer and the fence alarm already push through,
   *  lazily required (a 2 s sweep must not pull lib/landing-fix-sessions.js in at start-up). */
  async function defaultOwnerConflictNotify(record) {
    const { createCodeRedNotifier } = require('../landing-fix-sessions');
    await createCodeRedNotifier().conflict(record);
  }

  /** @returns {Promise<'lane_em'|'owner'|null>} who was told, or null when NEITHER could be */
  async function deliverEscalation(record) {
    let lane = null;
    try {
      lane = await laneOfJob(record.jobId);
    } catch (error) {
      // REPORT: a lane lookup that fails is not a licence to tell nobody — the owner surface below
      // is still reachable, and a delivered escalation beats a dropped one.
      console.error('[program-events] escalation lane read failed:', (error && error.message) || error);
      lane = null;
    }
    if (lane) {
      try {
        await deliverToLane(lane, record);
        return 'lane_em';
      } catch (error) {
        // REPORT: the lane's EM was unreachable this tick. Nothing is marked, so the escalation is still
        // owed and the next tick retries — and the owner is NOT also pushed, so one failed lane cannot
        // turn into a double notice.
        console.error('[program-events] escalation to the lane EM failed:', (error && error.message) || error);
        return null;
      }
    }
    try {
      if (notifyOwnerConflict) await notifyOwnerConflict(record);
      else await defaultOwnerConflictNotify(record);
      return 'owner';
    } catch (error) {
      // REPORT: the owner surface failed too; the escalation is owed, not spent (nothing was marked).
      console.error('[program-events] escalation to the owner surface failed:', (error && error.message) || error);
      return null;
    }
  }

  /** Escalate ONE job to a recipient that EXISTS. `job` skips the re-read when the caller holds it.
   *  @returns {Promise<'lane_em'|'owner'|null>} */
  async function escalateConflict(root, jobId, { why = 'target_gone', job = null } = {}) {
    const id = jobId === undefined || jobId === null ? '' : String(jobId);
    if (!id) return null;
    const reason = ESCALATION_WHYS.includes(String(why)) ? String(why) : 'target_gone';
    let record = job;
    if (!record) {
      try {
        record = await readJobAsync(root, `${id}.json`);
      } catch (error) {
        // REPORT: a job file we cannot read loses this tick's escalation, not the hold (the next pass
        // re-reads the same file).
        console.error('[program-events] escalation job read failed:', (error && error.message) || error);
        return null;
      }
    }
    if (!record) return null;
    const held = record.hold && typeof record.hold === 'object' ? record.hold : null;
    // Escalated once PER REASON, never repeatedly. The old
    // `if (held && held.escalated)` was once per HOLD, so the `submitter_not_local` mark (written by
    // `staleJobPass`) swallowed the resolver's later `conflict_unresolved` and neither live
    // job ever carried it. `holdEscalatedFor` is the writer's own rule (lib/landing/queue-holds.js).
    if (held && holdEscalatedFor(held, reason)) return null;
    const key = `${reason}|${root}|${id}`;
    if (deliveredEscalations.has(key)) return null; // this process delivered it already
    const payload = {
      jobId: id,
      why: reason,
      // The record names the HOLD it is about — `job.hold.reason` at escalation
      // time, or `null` when the job carries no hold. `escalationDetail` leads with it, and the
      // regression alarm compares it with the job's own hold, so neither ever has to guess.
      holdReason: held && held.reason ? String(held.reason) : null,
      state: record.state === undefined || record.state === null ? '' : String(record.state),
      branch: record.branch ? String(record.branch) : null,
      repo: record.repo ? String(record.repo) : null,
      paths: escalationPathsOf(record),
      ageMs: escalationAgeMs(record, nowMs()),
      detail: '',
    };
    payload.detail = escalationDetail(payload);
    const deliveredTo = await deliverEscalation(payload);
    if (!deliveredTo) return null; // nothing was delivered: the escalation is still owed (retry)
    deliveredEscalations.add(key);
    if (markHoldEscalatedAsync && held) {
      try {
        await markHoldEscalatedAsync(root, id, { why: reason, deliveredTo, holdReason: payload.holdReason });
      } catch (error) {
        // REPORT: the escalation WAS delivered (that is what this pass owes); only the record's copy of
        // it failed, so the next tick delivers a duplicate — at-least-once, never a silent drop.
        console.error('[program-events] markHoldEscalated failed after delivery:', (error && error.message) || error);
      }
    }
    return deliveredTo;
  }

  /** (Re)register one job read from `<root>/jobs`, or drop it once it is terminal. The mtime
   *  fallback is the explicit answer for a record naming no readable time (see `newestTimestampMs`).
   *  `selfBoxIds` is the sweep's own box-id fact, passed through the ONE locality rule
   *  (`noticeTargetIsLocal`) so a job forwarded from this machine's own mirror is `local` here — no
   *  `submitter_not_local` escalation for a session the same notice is being raised to. */
  function rememberStaleJob(root, job, fileMtimeMs, selfBoxIds = null) {
    const id = job && job.id ? String(job.id) : '';
    if (!id) return;
    const candidates = staleCandidates.get(root) || new Map();
    staleCandidates.set(root, candidates);
    if (TERMINAL_STATES.includes(String(job.state || ''))) {
      candidates.delete(id); // an outcome is not a stall — the job left the queue
      return;
    }
    const newest = newestTimestampMs(job);
    const newestMs = newest === null ? (Number.isFinite(fileMtimeMs) ? fileMtimeMs : null) : newest;
    candidates.set(id, {
      newestMs,
      agedFrom: newest === null ? 'file_mtime' : 'timestamp',
      state: String(job.state || ''),
      session: submitterSessionOf(job),
      local: noticeTargetIsLocal(job, selfBoxIds),
      branch: job.branch ? String(job.branch) : null,
      // Is the job HELD? A held job is the holder's to act on; an unheld one is
      // the QUEUE's (`isRunnableJob`), and the pass below must skip it.
      held: Boolean(job.hold),
    });
  }

  /** The root's jobs directory went away (a queue cleanup, or a root that is now a file). */
  function forgetRoot(root) {
    staleCandidates.delete(root);
  }

  /**
   * No landing job sits in ANY non-terminal state past `staleJobMs` without a
   * notice. LEVEL-triggered on this sweep's own cadence (no new scheduler): every pass asks "is this job
   * still stale?", and the store's deterministic id (reason `stale:<state>`, cause = the newest stamp)
   * is what makes a second tick append NOTHING. A job that moves is re-registered with a newer stamp, so
   * a later stall is news again. WHERE the notice goes is rule 1: a local, live submitter gets the
   * attention; a submitter that is absent, on another box, or gone ESCALATES — "a notice nobody can
   * receive must become a notice somebody can act on".
   *
   * The pass is about a job SOMEONE can act on. A non-terminal job with NO hold that is
   * RUNNABLE (`isRunnableJob`) is the queue's own to move, so it is skipped outright — no escalation and
   * no attention. The queue-level detector owns that symptom, once.
   * @returns {Promise<number[]>} the event ids enqueued by this pass
   */
  async function staleJobPass(root) {
    const raised = [];
    const candidates = staleCandidates.get(root);
    if (!Number.isFinite(staleJobMs) || staleJobMs <= 0 || !candidates || candidates.size === 0) return raised;
    const at = nowMs();
    for (const [jobId, entry] of [...candidates]) {
      const newestMs = Number(entry && entry.newestMs);
      if (!Number.isFinite(newestMs)) {
        // Unreachable for a registered candidate (the mtime fallback above is finite, or the file was
        // unreadable and never registered) — but a pass must never be the thing that throws.
        candidates.delete(jobId);
        continue;
      }
      const ageMs = Math.max(0, at - newestMs);
      if (ageMs < staleJobMs) continue;
      // A job with NO hold that a runner would take right now is the QUEUE's to
      // move, not its submitter's to answer for — paging a session about a queue fault it cannot act on
      // is the queue policy's own complaint (stopped sessions should be dismissed, not asked about).
      // `isRunnableJob` (lib/landing/queue-holds.js — the same one `land status` counts by), so the skip
      // here and the count a reader is shown cannot disagree. Skipped OUTRIGHT: no escalation, no
      // attention; the queue-level detector owns the symptom. A HELD stale job keeps today's path — and
      // its escalation now names the hold (`holdReason`). `entry.held` is the job's `hold` as registered
      // (`rememberStaleJob`), a cheap pre-filter so the read below happens only for the unheld case.
      if (entry.held !== true) {
        const job = await readJobAsync(root, `${jobId}.json`);
        if (job && isRunnableJob(job, at)) continue;
      }
      const session = entry.session ? String(entry.session) : '';
      const how = session ? (entry.local === true ? 'local' : 'submitter_not_local') : 'submitter_absent';
      if (how !== 'local' || !(await targetIsLive(session))) {
        // Not this box's session to notify, or one the platform calls dead — the local-only
        // liveness verdict is exactly the miss this guards against. Escalate rather than raise a row nobody reads.
        const why = how === 'local' ? 'target_gone' : how;
        const deliveredTo = await escalateConflict(root, jobId, { why });
        if (deliveredTo) {
          console.warn(`[program-events] stale landing job ${jobId} (${entry.state}, ${formatAge(ageMs)}) escalated to ${deliveredTo}: ${why}`);
        }
        continue;
      }
      const newestIso = new Date(newestMs).toISOString();
      const record = buildAttention({
        session,
        source: 'landing',
        item: jobId,
        reason: `stale:${entry.state}`,
        // What the notice is ABOUT: for a stalled job that is the instant it last moved — stable while
        // it stalls, different the moment it moves again.
        cause: newestIso,
        detail: `Landing job ${jobId} (${entry.branch || 'no branch'}) has been in state ${entry.state}`
          + ` for ${formatAge(ageMs)} (last movement ${newestIso}${entry.agedFrom === 'file_mtime' ? ', dated by the job file write' : ''}).`,
        next_step: `land inspect ${jobId}`,
        now: at,
      });
      const id = await raiseOnce(record);
      if (id !== null) raised.push(id);
    }
    return raised;
  }

  return { escalateConflict, staleJobPass, rememberStaleJob, forgetRoot };
}

/**
 * Record the FIRST attempt this conflict ever got — write-once, through the hold's own
 * writer (`lib/landing/queue-holds.js#holdJobLocked`, the narrow `firstAttemptAt` stamp). Best-effort by
 * construction: an unwritable hold must never stop the attempt the queue owes the job.
 */
async function stampFirstAttempt(root, jobId, at) {
  const atMs = Number.isFinite(Number(at)) ? Number(at) : Date.now();
  await holdJobAsync(root, jobId, { reason: 'conflict', firstAttemptAt: new Date(atMs).toISOString() });
}

// The in-process memo of this job's last attempt that ended with verdict
// `fixer`, keyed by job id → `{tip, targetTip}`. A repeat attempt whose (job tip, target tip) both
// match is PURE WASTE -- merge-tree is a function of the two commits (a stuck
// hold re-ran identical tree-merges on every pass). Per INSTANCE: a
// restart re-attempts once, which is correct. Entries are cleared on any non-`fixer` verdict, so a
// transient failure or a resolution does not suppress a later, genuinely different attempt.
const _lastFixerAttempt = new Map();

/** Test hook: forget every remembered attempt. */
function _resetConflictAttemptMemo() {
  _lastFixerAttempt.clear();
}

/**
 * The target branch's current tip, read asynchronously from git's own ref files
 * (loose `refs/heads/<target>`, else `packed-refs`; a linked worktree resolves through its gitdir and
 * `commondir`). `deps.readTargetTip` overrides it for tests. ANY failure -- no such ref, an unreadable
 * file, a `cwd` that is not a repository -- returns `null`, and a `null` tip BYPASSES the memo: the resolver then runs
 * exactly as it did before this change (fail open to today's behaviour, never a silent skip).
 * @returns {Promise<string|null>}
 */
async function readTargetTip(cwd, target, deps = {}) {
  if (typeof deps.readTargetTip === 'function') return deps.readTargetTip(cwd, target);
  // The ref is read straight from git's own files with async fs -- no child process at all, and no
  // import edge into the spawn layer (test-reach-lint). Order is git's: a loose ref wins over
  // packed-refs. A linked worktree's `.git` FILE names its gitdir, whose `commondir` holds the refs.
  try {
    const sha = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
    let gitDir = path.join(cwd, '.git');
    const st = await fs.promises.stat(gitDir);
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)\s*$/m.exec(await fs.promises.readFile(gitDir, 'utf8'));
      if (!m) return null;
      gitDir = path.resolve(cwd, m[1].trim());
    }
    let common = gitDir;
    try {
      common = path.resolve(gitDir, (await fs.promises.readFile(path.join(gitDir, 'commondir'), 'utf8')).trim());
    } catch { /* expected: a main checkout's gitdir has no commondir -- it IS the common dir */ }
    const ref = `refs/heads/${target}`;
    try {
      const loose = (await fs.promises.readFile(path.join(common, ref), 'utf8')).trim();
      if (sha.test(loose)) return loose;
    } catch { /* expected: the ref is packed, not loose */ }
    const packed = await fs.promises.readFile(path.join(common, 'packed-refs'), 'utf8');
    for (const line of packed.split('\n')) {
      const sp = line.indexOf(' ');
      if (sp > 0 && line.slice(sp + 1).trim() === ref && sha.test(line.slice(0, sp))) return line.slice(0, sp);
    }
    return null;
  } catch {
    // expected: an unreadable target (no such ref, a `cwd` that is not a git repository) -- the memo is
    // bypassed and the old attempt path runs unchanged.
    return null;
  }
}

/**
 * "Attempt the verdict first;
 * hold only on failure": what the queue DOES about a conflict hold. The hold stays the queue's state —
 * this decides the attempt, never the state.
 *
 * Order is fixed: the FLAG (with `CTM_LANDING_CONFLICT_RESOLVE=0` this is exactly
 * today's hold: `none`, and `parkExpiredConflicts` does what it always did), then the
 * queue's OWN pending-resolve guard, then the BOUND — clocked from `firstAttemptAt`, so a hold
 * that has NEVER been attempted is always attempted, however old it is (the old code read the
 * bound from `firstSince` BEFORE the attempt, so a hold that had never been attempted still
 * escalated with zero attempts) — and then the attempt itself
 * (`lib/landing/conflict-resolve.js#attemptConflictResolve`), whose four verdicts map onto this caller's
 * four actions. The bound still stops a pass re-attempting for ever; it is measured from the attempt,
 * not from the hold.
 *
 * `firstAttemptAtMs` is the write-once stamp on the hold (`firstAttemptAt`, read through
 * lib/landing/queue-holds.js#conflictFirstAttempt) — `null`/absent means "never attempted", which is
 * ALWAYS attempted. Every attempt this function spends is stamped before it runs, so a restart or a
 * re-hold cannot re-arm the clock.
 *
 * @param {{root: string, cwd?: string|null, jobId: string, job: object, at: number,
 *          firstAttemptAtMs?: number|null, deps?: object}} args
 * @returns {Promise<{action: 'none'|'resolved'|'regenerated'|'fixer'|'escalate', why?: string,
 *   commit?: string, entries?: object[], request?: object, ageMs?: number|null}>}
 */
async function resolveHeldConflict({ root, cwd = null, jobId, job, at, firstAttemptAtMs = null, deps = {} }) {
  if (!conflictResolveEnabled()) return { action: 'none', why: 'flag_off' };
  if (await hasPendingResolve(root, jobId, deps)) return { action: 'none', why: 'resolve_pending' };
  // The bound is measured from the FIRST ATTEMPT, and only when there IS one. `null`/absent/
  // unreadable means the queue has never tried — so it tries, whatever the hold's age. (`null` is
  // checked BEFORE the numeric cast: `Number(null)` is `0`, a finite number, which would read as
  // "attempted at the epoch" and escalate every never-attempted hold — the exact defect.)
  const attemptedAtMs = firstAttemptAtMs === null || firstAttemptAtMs === undefined
    ? null
    : (Number.isFinite(Number(firstAttemptAtMs)) ? Number(firstAttemptAtMs) : null);
  if (attemptedAtMs !== null) {
    const attemptAgeMs = Math.max(0, Number(at) - attemptedAtMs);
    if (attemptAgeMs >= conflictEscalateMs()) {
      // The bound's own verdict. `ageMs` is the ATTEMPT age (not the hold's): that is the clock
      // decided on, and it is what the escalation detail is about.
      return { action: 'escalate', why: 'conflict_unresolved', ageMs: attemptAgeMs };
    }
  }
  // The memo check. AFTER the bound (a bound verdict is not a repeat to
  // suppress) and BEFORE `markAttempted` (a skipped pass must not spend the bound's clock, and the
  // stamp should only ever precede a real attempt). A `null` target tip -- the target is unreadable, or
  // the caller has no `cwd` -- BYPASSES the memo entirely: the old attempt path runs.
  const target = (job && job.target) || 'main';
  const targetTip = cwd ? await readTargetTip(cwd, target, deps) : null;
  const last = _lastFixerAttempt.get(jobId);
  if (targetTip && last && last.tip === job.tip && last.targetTip === targetTip) {
    return { action: 'none', why: 'unchanged_since_attempt' };
  }
  const markAttempted = typeof deps.markAttempted === 'function' ? deps.markAttempted : stampFirstAttempt;
  try {
    await markAttempted(root, jobId, at, job);
  } catch (error) {
    // REPORT: the stamp only exists to start the bound's clock. A hold we cannot write must not cost the
    // job the attempt the queue owes it; the next pass stamps it, and until then nothing escalates.
    console.error('[program-events] first-attempt stamp failed:', (error && error.message) || error);
  }
  // Hand the resolver the (worktree, target tip) key so it validates the landing
  // config ONCE per main move, not once per pass. `null` when the tip is unknown: the resolver then
  // re-reads the config each time, i.e. today's behaviour.
  const attemptDeps = targetTip ? { ...deps, configKey: `${cwd}\0${targetTip}` } : deps;
  const outcome = await attemptConflictResolve({ root, cwd }, job, { deps: attemptDeps });
  if (outcome.ok && outcome.kind === 'merge') {
    _lastFixerAttempt.delete(jobId); // a resolution ends the hold: nothing to suppress next time
    return { action: 'resolved', kind: 'merge', commit: outcome.commit };
  }
  if (outcome.ok && outcome.kind === 'regenerate') {
    _lastFixerAttempt.delete(jobId);
    return { action: 'regenerated', kind: 'regenerate', entries: outcome.entries };
  }
  if (!outcome.ok && outcome.kind === 'escalate') {
    _lastFixerAttempt.delete(jobId); // Only a `fixer` verdict is memoized; anything else retries
    // An attempt that FAILED OUTRIGHT (`resolve_error:*` — a git call or a config read that never got as
    // far as a decision) is not news, and it is not the bound's escalation either: the bound is the clock
    // check above, and the job stays held meanwhile, so nothing is silent. Retried next pass.
    return outcome.why.startsWith('resolve_error:')
      ? { action: 'none', why: 'attempt_failed' }
      : { action: 'escalate', why: outcome.why };
  }
  // The ONE memoized verdict: a `fixer` request. Remember (tip, targetTip) so the next
  // pass with unchanged inputs is skipped. With no target tip there is nothing to compare, so the memo
  // stays cleared and every pass attempts (fail-open).
  if (targetTip) _lastFixerAttempt.set(jobId, { tip: job.tip, targetTip });
  else _lastFixerAttempt.delete(jobId);
  return { action: 'fixer', request: outcome.request };
}

/**
 * The once-only guard: is a resolve job for this id already queued or in flight? Re-attempting a
 * clean merge on every pass would submit one resolve job per pass, so the queue's OWN record is the guard
 * — read from the job files, exactly as this sweep reads everything else (CTM may have restarted since,
 * so an in-memory mark would be the wrong place for it).
 */
async function hasPendingResolve(root, jobId, deps = {}) {
  if (typeof deps.hasPendingResolve === 'function') return Boolean(await deps.hasPendingResolve(root, jobId));
  if (!root || !jobId) return false;
  // `_jobsJsonCache` reads every `*.json` in `<root>/jobs` once and re-reads only what changed.
  // `isFinal` is `() => false`: the job store has a terminal → non-terminal path (`recoverJob`), so no
  // record may be skipped without a `stat`. A missing directory yields an empty list (nothing pending),
  // and a torn file is dropped silently — this pass's business is only the records it can read.
  const entries = await _jobsJsonCache.read(path.join(root, 'jobs'), { isFinal: () => false });
  for (const { record } of entries) {
    if (!record || record.resolves !== jobId) continue;
    if (!TERMINAL_STATES.includes(String(record.state || ''))) return true;
  }
  return false;
}

/** The worktree a job's `repo` (a git common dir) belongs to — `null` when the record names none. */
function workdirForJob(job) {
  const repo = job && job.repo ? String(job.repo) : '';
  if (!repo) return null;
  return path.basename(repo) === '.git' ? path.dirname(repo) : repo;
}

module.exports = {
  createLandingEscalation,
  conflictParkMs,
  parkedPathSummary,
  parkedConflictDetail,
  PARKED_CONFLICT_REASON,
  PARKED_DETAIL_PATH_MAX,
  escalationDetail,
  escalationAgeMs,
  mergeSlugFor,
  handoverLineFor,
  STALE_JOB_MS,
  newestTimestampMs,
  resolveHeldConflict,
  readTargetTip,
  _resetConflictAttemptMemo,
  hasPendingResolve,
  workdirForJob,
};
