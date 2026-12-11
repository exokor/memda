'use strict';

// The
// follow-up WATCHDOG STEP. Three jobs, one beat, all read-only over rows CTM already owns and all
// writing through the ONE event writer the watchdog itself uses (`enqueueProgramEvent`, injected — see
// lib/program/watchdog.js). Nothing here is a second store, a new renderer or a new delivery class.
//
//   * EM cadence. While a follow-up is `open`, NOT owner-blocked and has no successor, push
//     the EM ONE `attention` row (`reason:'followup_open'`) at ages 30 min / 2 h / 6 h / 24 h, then
//     daily — the SAME ages as the owner-question reminders (`lib/program/owner-questions.js#REMIND_AGES_MS` via `remindAgeMs`),
//     with no cap. The count IS the age index: the row's id carries `push_count`, so a second tick at
//     the same age writes nothing and `markPushed` moves the row to the next step.
//   * Successor check (GTD's weekly review, automated). A `design` lane that ended `completed` /
//     `adopted_closed` within the window with NEITHER `next_step` NOR `next_step_waiver` on its
//     ended record gets ONE `attention` row (`reason:'design_lane_no_next_step'`, id
//     `design_no_next:<ticket>`). This catches ends that bypassed the lane_end gate (flag off,
//     owner closes, peer-machine ends). Because the event writer does NOT dedupe on a payload id, a
//     durable guard reads `program_events` first, so the row is sent once ever.
//   * Auto-settle. A `lane_ready_push` follow-up settles `done` by `ctm` once the source lane has
//     ended — the push is moot.
//   * ENDED-LANE withdraw (an idle program should dismiss itself rather than ask).
//     Every open owner question whose ASKER is the `ctm_session_id` of a lane that has ENDED is closed
//     by CTM (`close_kind='no_owner_action'`, the note naming the ended lane). A question a program's
//     CURRENT EM asked is never touched — that is the EM's own to close — and neither is a lane that has
//     not ended. The linked follow-up (when still open) drops its owner flag, so the item stays open as
//     the EM's own.
//   * no-action withdraw. A ready-push
//     follow-up whose push a USABLE grant covers stops needing the owner: its `needs_owner` drops to 0
//     and CTM withdraws the linked owner question (`close_kind='no_owner_action'`, the note naming the
//     grant). The follow-up STAYS OPEN as the EM's own item, so the next pass keeps tracking it. Coverage is the
//     push guard's OWN non-consuming matcher (`pushCoveredByGrant`) — one definition, never a second
//     SQL guess (the private query this replaces only ever matched a per-lane grantee, so a program-wide
//     standing grant never counted). A revoked/expired/exhausted grant changes nothing.
//   * LANDED-PUSH withdraw. A ready-push follow-up whose
//     source lane LATER reported a `program_reports` row carrying a landing job (`landing_job_id`) is a
//     push the merge queue integrates: its `needs_owner` drops and CTM withdraws the linked question
//     (`close_kind='no_owner_action'`, the note naming the landing job) — the owner has nothing to
//     decide. Same writes as the no-action withdraw (`dropOwnerFlagAndWithdraw`), only the note differs; the follow-up STAYS
//     OPEN as the EM's own.
//
// FAILURE IS REPORTED, NEVER THROWN. One bad row never stops the others: every item runs
// under its own try/catch, and each pass is wrapped again, so `tick()` always resolves.
//
// With `CTM_PROGRAM_FOLLOWUPS` off, `tick()` reads nothing and writes nothing.

const { REMIND_AGES_MS, remindAgeMs, formatAge, NO_ACTION_NOTE_LANE_ENDED } = require('./owner-questions');
const { getProgram } = require('./store-read');
// The ONE non-consuming "does a usable grant cover this push" read — the push guard's own
// matcher, so the sweep and the guard can never disagree about coverage.
const { pushCoveredByGrant } = require('./push-guard');
// The window and the watchdog's own beat — the SAME constants lib/program/watchdog.js exports, never
// a second copy.
const { ENDED_PROGRAM_CLOSE_WINDOW_MS, WATCHDOG } = require('./watchdog');
const { programFollowupsEnabled } = require('./followups-flag');

// The one instruction the EM reads on a tracked row.
const FOLLOWUP_OPEN_NEXT_STEP = 'Start it (lane_create follows_up), or settle it (memda_program_followup).';
// The one instruction the EM reads on a settled row.
const DESIGN_NO_NEXT_NEXT_STEP = 'File the next step (memda_program_followup add) or start the successor lane.';
// The outcome pair for a settle with two "closed, and a successor is owed" outcomes.
const DESIGN_END_OUTCOMES = Object.freeze(['completed', 'adopted_closed']);
// The one settle note — inside the 10..300 char bound a `done` settle requires.
const SETTLE_NOTE_LANE_ENDED = 'Auto-settled by CTM: the lane ended, so this push is moot.';

/** A JSON column back as a value, or null — a hand-edited row must not break the sweep. */
function parseJsonColumn(value) {
  if (value === undefined || value === null || value === '') return null;
  try {
    return JSON.parse(String(value));
  } catch {
    // expected: a value this column never held is "no record", never a throw
    return null;
  }
}

/** `{id,...}` present on an ended record (the gate reads the STORED keys, not the op's). */
function hasKey(record, key) {
  return Boolean(record) && Object.prototype.hasOwnProperty.call(record, key);
}

/** The ids of every still-`open` owner question — the "owner-blocked" test. */
function openOwnerQuestionIds(db) {
  try {
    const rows = db.prepare("SELECT id FROM owner_questions WHERE state = 'open'").all();
    return new Set((rows || []).map((row) => String(row.id)));
  } catch {
    // expected: no owner_questions table yet — nothing is open, so nothing blocks a follow-up
    return new Set();
  }
}

/** Owner-blocked = `needs_owner=1` AND its owner question is still `open`. */
function isOwnerBlocked(row, openQuestionIds) {
  if (!row || Number(row.needs_owner) !== 1) return false;
  const questionId = row.owner_question_id === undefined || row.owner_question_id === null
    ? '' : String(row.owner_question_id);
  if (!questionId) return false; // no linked question -> nothing is open to block it (the literal reading)
  return openQuestionIds.has(questionId);
}

/**
 * The follow-up sweep.
 * @param {object} deps
 * @param {Function|object} deps.store the program store's single owner mutation: store(op, args)
 * @param {Function|object} deps.db the core handle (or a getter) the read-only queries run on
 * @param {object} deps.followups the lib/program/followups.js instance (its `list`/`markPushed`/
 *   `settle`/`clearNeedsOwner`/`withdrawOwnerQuestion`/`withdrawEndedLaneQuestion` are the only writers
 *   this module uses)
 * @param {Function} deps.enqueueProgramEvent `(store, programId, target, kind, payload, at)` — the
 *   watchdog's own writer (lib/program/watchdog.js#enqueueProgramEvent), shared rather than copied
 * @param {Function} [deps.emTargetFor] `(programId) => emSessionId|null` — the program's active EM
 * @param {Function} [deps.now] () => epoch ms
 * @param {object} [deps.log] a logger with `.error` (default console)
 * @returns {{tick:Function}}
 */
function createFollowupSweep(deps = {}) {
  const store = typeof deps.store === 'function' ? deps.store : (deps.store && deps.store.mutate);
  if (typeof store !== 'function') throw new TypeError('program/followup-sweep: deps.store (op, args) is required');
  const handle = typeof deps.db === 'function' ? deps.db : () => deps.db;
  // `followups` is the lib/program/followups.js instance. A caller may hand in the object OR a getter
  // (production does the latter: lib/api/programs.js#followups is built by `configure()`, which runs
  // after this loop starts), resolved per pass. Absent at call time is "not configured yet" — skipped,
  // never a throw.
  const followupsOf = typeof deps.followups === 'function' ? deps.followups : () => deps.followups;
  if (typeof deps.followups !== 'function' && (!deps.followups || typeof deps.followups !== 'object')) {
    throw new TypeError('program/followup-sweep: deps.followups (the followups.js instance or a getter) is required');
  }
  const enqueueProgramEvent = typeof deps.enqueueProgramEvent === 'function' ? deps.enqueueProgramEvent : null;
  if (!enqueueProgramEvent) throw new TypeError('program/followup-sweep: deps.enqueueProgramEvent is required');
  const emTargetFor = typeof deps.emTargetFor === 'function' ? deps.emTargetFor : () => null;
  const clock = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const logger = deps.log && typeof deps.log.error === 'function' ? deps.log : console;

  /** Every OPEN follow-up across every program. Read-only; an unreadable table is "none" (+ report). */
  function readOpenFollowups() {
    try {
      return handle().prepare("SELECT * FROM program_followups WHERE state = 'open' ORDER BY created_at ASC, rowid ASC").all();
    } catch (error) {
      logger.error('[followup-sweep] open follow-ups unreadable:', (error && error.message) || error);
      return [];
    }
  }

  /** The ids of every still-`open` owner question. Read-only; unreadable is an empty set. */
  function readOpenOwnerQuestionIds() {
    return openOwnerQuestionIds(handle());
  }

  /** A lane slug for a follow-up's source ticket, falling back to the ticket id. */
  function laneLabelFor(ticketId) {
    if (!ticketId) return 'EM';
    try {
      const row = handle().prepare('SELECT slug FROM program_lanes WHERE ticket_id = ?').get(String(ticketId));
      if (row && row.slug) return String(row.slug);
    } catch (error) {
      logger.error('[followup-sweep] lane label unreadable:', (error && error.message) || error);
    }
    return String(ticketId);
  }

  /** One pass over every open, unblocked, successor-less follow-up. */
  async function tickEmCadence(at) {
    const fu = followupsOf();
    if (!fu || typeof fu.markPushed !== 'function') return 0; // not configured yet — nothing to advance
    const rows = readOpenFollowups();
    if (!rows.length) return 0;
    const openQuestionIds = readOpenOwnerQuestionIds();
    let sent = 0;
    for (const row of rows) {
      try {
        if (row.successor_ticket_id) continue; // already started — tracking stops
        if (isOwnerBlocked(row, openQuestionIds)) continue; // The owner question reminds, not the EM
        const base = Number(row.clock_base_ms);
        const age = Number.isFinite(base) ? Math.max(0, at - base) : 0;
        const count = Number(row.push_count || 0);
        if (age < remindAgeMs(count)) continue; // not yet due at this push_count
        const programId = String(row.program_id);
        const id = `followup_open:${row.id}:${count}`;
        const detail = `${String(row.kind)}: ${String(row.text)} (from lane ${laneLabelFor(row.source_ticket_id)}), open ${formatAge(age)}`;
        await enqueueProgramEvent(store, programId, emTargetFor(programId), 'attention', {
          id, reason: 'followup_open', detail, next_step: FOLLOWUP_OPEN_NEXT_STEP, followup_id: String(row.id),
        }, at);
        await fu.markPushed(row.id, at);
        sent += 1;
      } catch (error) {
        // REPORT: one row's failure must not cost the others their push; `push_count` is untouched, so
        // the next tick retries the same step.
        logger.error('[followup-sweep] EM cadence failed for follow-up', row && row.id, (error && error.message) || error);
      }
    }
    return sent;
  }

  /** A durable "this id was already written" read — the event writer does NOT dedupe on a payload id. */
  function eventWithIdExists(id) {
    try {
      const row = handle().prepare('SELECT 1 AS n FROM program_events WHERE json_extract(payload_json, \'$.id\') = ? LIMIT 1').get(String(id));
      return Boolean(row);
    } catch (error) {
      // REPORT and FAIL CLOSED: an unreadable history cannot promise "once ever", so this pass skips
      // (the fact is level-triggered — the next tick retries) rather than risk a duplicate.
      logger.error('[followup-sweep] successor-check history unreadable:', (error && error.message) || error);
      return true;
    }
  }

  /** One pass over the lanes that ended inside the window without a next step. */
  async function tickSuccessorCheck(at) {
    let lanes = [];
    const sinceIso = new Date(at - ENDED_PROGRAM_CLOSE_WINDOW_MS).toISOString();
    try {
      lanes = handle().prepare(`SELECT * FROM program_lanes
          WHERE lane_class = 'design' AND ended_json IS NOT NULL AND json_extract(ended_json, '$.at') >= ?
          ORDER BY json_extract(ended_json, '$.at') ASC, ticket_id ASC`).all(sinceIso);
    } catch (error) {
      // expected: no program_lanes table yet (a database that never ran a program) — nothing to check
      logger.error('[followup-sweep] design lanes unreadable:', (error && error.message) || error);
      return 0;
    }
    let sent = 0;
    for (const lane of lanes) {
      try {
        const ended = parseJsonColumn(lane.ended_json);
        if (!DESIGN_END_OUTCOMES.includes(String(ended && ended.outcome))) continue;
        if (hasKey(ended, 'next_step') || hasKey(ended, 'next_step_waiver')) continue;
        const ticket = String(lane.ticket_id);
        const id = `design_no_next:${ticket}`;
        if (eventWithIdExists(id)) continue; // durable guard: one row ever
        const programId = String(lane.program_id);
        const detail = `Design lane ${lane.slug || ticket} ended ${ended.outcome} with no next step and no waiver.`;
        await enqueueProgramEvent(store, programId, emTargetFor(programId), 'attention', {
          id, reason: 'design_lane_no_next_step', detail, next_step: DESIGN_NO_NEXT_NEXT_STEP, ticket_id: ticket,
        }, at);
        sent += 1;
      } catch (error) {
        // REPORT: one lane's failure must not stop the others.
        logger.error('[followup-sweep] successor check failed for lane', lane && lane.ticket_id, (error && error.message) || error);
      }
    }
    return sent;
  }

  /** A `lane_ready_push` follow-up's lane — its row, for the ended / grant-used test. */
  function laneRow(ticketId) {
    if (!ticketId) return null;
    try {
      return handle().prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(String(ticketId));
    } catch (error) {
      logger.error('[followup-sweep] lane row unreadable:', (error && error.message) || error);
      return null;
    }
  }

  /**
   * The push target a ready-push follow-up stands for — `{remote_url, ref, sha}` read from
   * the ready report that filed it. The follow-up's `source_ref` IS the push sha; the remote and ref
   * live only on `program_reports.push_json`, matched by (ticket_id = source_ticket_id, push sha =
   * source_ref). `null` when no such report is readable — nothing to check coverage against.
   */
  function pushTargetFor(row) {
    const ticketId = row.source_ticket_id === undefined || row.source_ticket_id === null ? '' : String(row.source_ticket_id);
    const sha = row.source_ref === undefined || row.source_ref === null ? '' : String(row.source_ref);
    if (!ticketId || !sha) return null;
    let reports = [];
    try {
      // `SELECT *` (never a column list) so a database whose program_reports predates push_json
      // answers "no push target" instead of throwing.
      reports = handle().prepare('SELECT * FROM program_reports WHERE ticket_id = ? ORDER BY at DESC, id DESC').all(ticketId);
    } catch (error) {
      logger.error('[followup-sweep] ready reports unreadable:', (error && error.message) || error);
      return null;
    }
    for (const report of reports || []) {
      const push = parseJsonColumn(report && report.push_json);
      if (!push || !push.remote_url || !push.ref) continue;
      if (String(push.sha || '').toLowerCase() !== sha.toLowerCase()) continue;
      return { remote_url: String(push.remote_url), ref: String(push.ref), sha: String(push.sha) };
    }
    return null;
  }

  /** The note a coverage withdraw carries — inside the 10..300 char bound a `withdrawn` row needs. */
  function coveredNote(grantId) {
    return `Covered by grant ${grantId}: no owner action needed.`;
  }

  /** The note a merge-queue withdraw carries (10..300 chars, like its siblings). */
  function landedNote(jobId) {
    return `lands through the merge queue (landing job ${jobId}); nobody needs to act.`;
  }

  /**
   * The landing job a ready-push follow-up's source lane reported AFTER the push was filed. The follow-up's `created_at`
   * is the moment the filing report was recorded, so a `program_reports` row for the SAME lane with a
   * non-empty `landing_job_id` and `at >= created_at` is the later "it now lands through the queue"
   * hand-in. Read-only; `null` when there is none (or the read fails) — the caller then keeps today's
   * behaviour. A row whose `created_at` is unreadable is skipped: "later" cannot be proven (fail safe —
   * the owner keeps being asked, which is recoverable; a wrong withdraw is not).
   * @returns {string|null} the landing job id
   */
  function landingJobFor(row) {
    const ticketId = row.source_ticket_id === undefined || row.source_ticket_id === null ? '' : String(row.source_ticket_id).trim();
    if (!ticketId) return null;
    const createdAt = row.created_at === undefined || row.created_at === null ? NaN : Date.parse(String(row.created_at));
    if (!Number.isFinite(createdAt)) return null;
    let reports = [];
    try {
      // `SELECT *` (never a column list) so a database whose program_reports predates landing_job_id
      // answers "no landing job" instead of throwing.
      reports = handle().prepare('SELECT * FROM program_reports WHERE ticket_id = ? ORDER BY id DESC').all(ticketId);
    } catch (error) {
      logger.error('[followup-sweep] landing reports unreadable:', (error && error.message) || error);
      return null;
    }
    for (const report of reports || []) {
      const job = report && report.landing_job_id !== undefined && report.landing_job_id !== null
        ? String(report.landing_job_id).trim() : '';
      if (!job) continue;
      const at = report && report.at ? Date.parse(String(report.at)) : NaN;
      if (!Number.isFinite(at) || at < createdAt) continue; // not LATER than the filing report
      return job;
    }
    return null;
  }

  /**
   * The ONE "take the owner out of the loop" pair — drop the row's owner flag WITHOUT moving its
   * state (the item stays OPEN as the EM/LT's own; tracking continues) and withdraw the linked owner
   * question `no_owner_action` with the caller's note. Both writes are REPORTED, never thrown: one row's
   * fault must not stop the pass.
   */
  async function dropOwnerFlagAndWithdraw(fu, row, at, note) {
    if (String(row.needs_owner) === '1') await fu.clearNeedsOwner({ id: row.id, at });
    const questionId = row.owner_question_id === undefined || row.owner_question_id === null ? '' : String(row.owner_question_id);
    if (questionId && typeof fu.withdrawOwnerQuestion === 'function') {
      const res = await fu.withdrawOwnerQuestion({ questionId, note });
      if (res && res.ok === false && res.code !== 'not_open') {
        // REPORT: the flag is already dropped; the next tick retries the question.
        logger.error('[followup-sweep] could not withdraw the no-action question', questionId, res.code);
      }
    }
  }

  /**
   * One covered follow-up — the program holds a USABLE grant that covers its push, so the owner flag
   * drops and the linked owner question is withdrawn, the note naming the grant.
   * @returns {Promise<boolean>} true when the row was handled (its flag dropped)
   */
  async function withdrawCoveredFollowup(fu, row, at) {
    const target = pushTargetFor(row);
    if (!target) return false;
    const covered = pushCoveredByGrant({
      db: handle(), programId: String(row.program_id),
      remoteUrl: target.remote_url, ref: target.ref, sha: target.sha, now: at,
    });
    if (!covered.covered) return false;
    await dropOwnerFlagAndWithdraw(fu, row, at, coveredNote(covered.grant_id));
    return true;
  }

  /**
   * One landed follow-up — the source lane later reported a landing job for the same push, so
   * the work integrates through the merge queue and the owner has nothing to act on. Same pair of writes
   * as the no-action withdraw (`dropOwnerFlagAndWithdraw`), with the merge-queue note. Only fires on a row that still has an
   * OPEN linked question ("needs_owner=1 and an open linked question"): a question the owner
   * already answered is left alone.
   * @returns {Promise<boolean>} true when the row was handled
   */
  async function withdrawLandedFollowup(fu, row, at, openQuestionIds) {
    if (String(row.needs_owner) !== '1') return false;
    const questionId = row.owner_question_id === undefined || row.owner_question_id === null ? '' : String(row.owner_question_id);
    if (!questionId || !openQuestionIds || !openQuestionIds.has(questionId)) return false;
    const jobId = landingJobFor(row);
    if (!jobId) return false;
    await dropOwnerFlagAndWithdraw(fu, row, at, landedNote(jobId));
    return true;
  }

  /**
   * The ready-push pass. A follow-up whose source lane ended settles `done`;
   * otherwise, when its push now lands through the merge queue or a USABLE grant of the program
   * covers it, its owner flag drops and the linked owner question is withdrawn `no_owner_action`.
   * Anything else is left exactly as it was.
   */
  async function tickAutoSettle(at) {
    const fu = followupsOf();
    if (!fu || typeof fu.settle !== 'function') return 0; // not configured yet — nothing to settle
    const rows = readOpenFollowups().filter((row) => String(row.source_kind) === 'lane_ready_push');
    if (!rows.length) return 0;
    const openQuestionIds = readOpenOwnerQuestionIds();
    let settled = 0;
    for (const row of rows) {
      try {
        const lane = laneRow(row.source_ticket_id);
        if (lane && lane.ended_json) {
          await fu.settle({ programId: String(row.program_id), id: row.id, state: 'done', by: 'ctm', note: SETTLE_NOTE_LANE_ENDED });
          settled += 1;
          continue;
        }
        // The merge queue first: a push that lands through it needs no owner decision whatever a grant
        // says. The coverage read is the fallback for a push still waiting on the owner.
        const handled = (await withdrawLandedFollowup(fu, row, at, openQuestionIds))
          || (await withdrawCoveredFollowup(fu, row, at));
        if (handled) settled += 1;
      } catch (error) {
        // REPORT: one row's failure must not stop the others.
        logger.error('[followup-sweep] auto-settle failed for follow-up', row && row.id, (error && error.message) || error);
      }
    }
    return settled;
  }

  /** The `ctm_session_id` of every lane that has ENDED (any program, any class). Read-only. */
  function endedLaneSessionIds() {
    try {
      const rows = handle().prepare('SELECT ctm_session_id FROM program_lanes WHERE ended_json IS NOT NULL AND ctm_session_id IS NOT NULL').all() || [];
      return new Set(rows.map((row) => String(row.ctm_session_id).trim()).filter(Boolean));
    } catch (error) {
      // expected: no program_lanes table yet (a database that never ran a program) — nothing ended
      logger.error('[followup-sweep] ended lanes unreadable:', (error && error.message) || error);
      return new Set();
    }
  }

  /** The `ctm_session_id` of every program's current EM. Read-only. */
  function programEmSessionIds() {
    try {
      const rows = handle().prepare('SELECT em_ctm_session_id FROM programs WHERE em_ctm_session_id IS NOT NULL').all() || [];
      return new Set(rows.map((row) => String(row.em_ctm_session_id).trim()).filter(Boolean));
    } catch (error) {
      // expected: no programs table yet — no EM to protect
      logger.error('[followup-sweep] program EMs unreadable:', (error && error.message) || error);
      return new Set();
    }
  }

  /**
   * Withdraw every open owner question whose ASKER is a lane that has ENDED.
   * CTM closes it itself (`no_owner_action`) — there is nothing left to act on, so the owner must not be
   * reminded again. Two rows are NEVER touched: one asked by a program's CURRENT EM (that question is the
   * EM's own to close), and one whose asker is a lane that has not ended. Every row runs under its own
   * try/catch (one bad row never stops the others), and a missing/unreachable instance is `0`, never a
   * throw.
   * @returns {Promise<number>} the number of questions withdrawn
   */
  async function tickEndedLaneQuestions() {
    const fu = followupsOf();
    if (!fu || typeof fu.withdrawEndedLaneQuestion !== 'function') return 0; // not configured yet
    let rows = [];
    try {
      rows = handle().prepare("SELECT * FROM owner_questions WHERE state = 'open'").all() || [];
    } catch (error) {
      // expected: no owner_questions table yet (a database that never opened a question)
      logger.error('[followup-sweep] open owner questions unreadable:', (error && error.message) || error);
      return 0;
    }
    if (!rows.length) return 0;
    const ended = endedLaneSessionIds();
    if (!ended.size) return 0;
    const emSessions = programEmSessionIds();
    let withdrawn = 0;
    for (const row of rows) {
      try {
        const asker = row && row.asker_session_id !== undefined && row.asker_session_id !== null
          ? String(row.asker_session_id).trim() : '';
        if (!asker || !ended.has(asker)) continue; // the lane that asked has not ended
        if (emSessions.has(asker)) continue; // never the program's current EM's own question
        const res = await fu.withdrawEndedLaneQuestion({ questionId: String(row.id), note: NO_ACTION_NOTE_LANE_ENDED });
        if (res && res.ok) withdrawn += 1;
      } catch (error) {
        // REPORT: one row's failure must not stop the others.
        logger.error('[followup-sweep] ended-lane withdraw failed for question', row && row.id, (error && error.message) || error);
      }
    }
    return withdrawn;
  }

  /**
   * ONE pass of the four jobs. Never throws: each pass reports its own faults and `tick()` resolves.
   * @returns {Promise<{em:number, successor:number, settled:number, skipped?:string}>}
   */
  async function tick() {
    if (!programFollowupsEnabled()) return { em: 0, successor: 0, settled: 0, skipped: 'flag_off' };
    const at = Number(clock());
    const summary = { em: 0, successor: 0, settled: 0 };
    // Run FIRST: a follow-up that settles this tick is `done`, and one whose owner flag drops
    // stops being owner-blocked — so tracking judges it against the state this pass just wrote.
    try {
      summary.settled = await tickAutoSettle(at);
    } catch (error) {
      logger.error('[followup-sweep] auto-settle pass failed:', (error && error.message) || error);
    }
    // An ended asking lane's questions are withdrawn by CTM. Folded into `settled` (the summary
    // shape is pinned by tests) — both are CTM's own auto-closes.
    try {
      summary.settled += await tickEndedLaneQuestions();
    } catch (error) {
      logger.error('[followup-sweep] ended-lane withdraw pass failed:', (error && error.message) || error);
    }
    try {
      summary.em = await tickEmCadence(at);
    } catch (error) {
      logger.error('[followup-sweep] EM cadence pass failed:', (error && error.message) || error);
    }
    try {
      summary.successor = await tickSuccessorCheck(at);
    } catch (error) {
      logger.error('[followup-sweep] successor-check pass failed:', (error && error.message) || error);
    }
    return summary;
  }

  return Object.freeze({ tick });
}

/**
 * Wiring: build the sweep over the production surfaces and start its own unref'd timer
 * (`WATCHDOG.tickMs`, the same beat as the owner-question reminder tick — lib/program/watchdog-wiring.js
 * starts both). One pass at a time; a store slower than the beat is skipped, never stacked. The EM
 * target is the program's active EM session, the same rule lib/api/programs#emTargetForProgram uses.
 *
 * Kept HERE rather than inline in watchdog-wiring.js, which is at its file-size cap.
 * @param {object} deps the `createFollowupSweep` deps, plus `{ onError?, intervalMs? }`
 * @returns {{tick:Function, stop:Function}}
 */
function startFollowupSweep(deps = {}) {
  const handle = typeof deps.db === 'function' ? deps.db : () => deps.db;
  const sweep = createFollowupSweep({
    ...deps,
    emTargetFor: typeof deps.emTargetFor === 'function' ? deps.emTargetFor : (programId) => {
      const program = getProgram(handle(), programId);
      return program && program.state === 'active' && program.emCtmSessionId ? String(program.emCtmSessionId) : null;
    },
  });
  const intervalMs = Number.isFinite(deps.intervalMs) ? Number(deps.intervalMs) : WATCHDOG.tickMs;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    sweep.tick()
      .catch((error) => { if (typeof deps.onError === 'function') deps.onError(error); })
      .finally(() => { running = false; });
  }, intervalMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return { tick: sweep.tick, stop: () => clearInterval(timer) };
}

module.exports = {
  createFollowupSweep,
  startFollowupSweep,
  FOLLOWUP_OPEN_NEXT_STEP,
  DESIGN_NO_NEXT_NEXT_STEP,
  DESIGN_END_OUTCOMES,
  SETTLE_NOTE_LANE_ENDED,
  isOwnerBlocked,
  openOwnerQuestionIds,
  REMIND_AGES_MS,
};
