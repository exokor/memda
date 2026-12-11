'use strict';

// THE STUCK-SCREEN NOTICE — a program lane that has sat on a screen CTM did not answer (a numbered
// menu, a generic blocking dialog, or a screen the resume hard ceiling gave up on) for
// `RESUME_BLOCKED_NOTICE_MS` (2 min) writes ONE `lane.resume_blocked` row to its program's EM. Until
// this existed, every EM event addressed to a blocked lane's lead was held as `target_busy` and retried
// forever, and the only lane-directed escalations were far slower or went to the owner
// (`lane.unreachable` needs 20 min; `lane.dialog_owner_asked` needs 15 min and asks the owner). In the
// incident the EM never learned of the screen for hours.
//
// WHY THIS MODULE EXISTS, AND WHY IT IS PURE-LOOKING. The detection STAMP is set where the wait is
// raised (server/parts/30-wait-state.js, and the ceiling fire in server/parts/32-resume-lifecycle.js);
// the WATCHDOG STEP lives here (not in lib/program/watchdog-lane-steps.js, which is at its own-line
// budget) and is a one-line factory call there; the production readers are built in
// lib/program/watchdog-wiring.js (see `createLaneResumeBlockedDeps`), so the step stays testable in
// isolation.
//
// THE RULES THIS MODULE OWNS
//   * Age.    A stamp older than `RESUME_BLOCKED_NOTICE_MS` on a lane's LIVE session is the fact. The
//             age is measured from the stamp's own `at` (the frame the screen was first seen), never from
//             the lane's last output — a blocking screen is a screen that stopped moving.
//   * Once.   ONE row per (session, launch generation, screen fingerprint), across ticks AND restarts.
//             The dedup is the durable `lane.resume_blocked` program-event row itself (the same "the row
//             IS the episode" shape lib/program/lane-dialog-owner.js#dialogOwnerAskedFor uses): an
//             in-memory Set would re-notify the EM every boot, and this process restarts often.
//   * Facts.  PURE `resumeBlockedFacts` reads only `{lane, session, now}` — the excerpt and title were
//             captured at STAMP time (the raise holds the viewport; the watchdog does not), so nothing
//             here re-reads a terminal.

const { laneDialogOwnerKeys } = require('./lane-dialog-owner');

/**
 * How long a program lane may sit on a screen CTM did not answer before its EM is told. 2 min — the
 * window, short enough to beat the 5-minute budget and far shorter than the 20-min
 * `lane.unreachable` notice.
 * @type {number}
 */
const RESUME_BLOCKED_NOTICE_MS = 120_000;

/** The durable notice kind: one `program_events` row per (session, generation, fingerprint). */
const RESUME_BLOCKED_KIND = 'lane.resume_blocked';

/** The closed set of screen kinds a stamp may carry (the ceiling's unverified admission included). */
const RESUME_BLOCKED_SCREEN_KINDS = Object.freeze(['choice', 'dialog', 'ceiling_unverified']);

/** Trimmed string, or '' for null/undefined. */
function text(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

/** Call `fn` and swallow a throw as null — the callSafely shape the sibling steps use, local so this
 * module pulls in no step factory. */
function callSafely(fn) {
  try {
    return fn();
  } catch {
    return null; // expected: a reader that throws is a reader with no fact, never a dead tick
  }
}

/**
 * The fact, or null. PURE — reads only the lane row, the live session and the clock. The session must be
 * the lane's OWN session, carry a `_blockedScreenSince` stamp (set at raise time), and the stamp must be
 * at least `RESUME_BLOCKED_NOTICE_MS` old and name a known screen kind.
 * @param {{lane?:object, session?:object, now?:number}} args
 * @returns {null|{ticket_id:string, program_id:string, ctm_session_id:string, generation:number,
 *   screen_kind:string, title:(string|null), excerpt:string, detected_at:string, age_ms:number,
 *   fingerprint:string}}
 */
function resumeBlockedFacts({ lane, session, now } = {}) {
  if (!lane || !session) return null;
  const ctmSessionId = text(lane.ctmSessionId);
  if (!ctmSessionId) return null;
  if (session.id !== undefined && session.id !== null && String(session.id) !== ctmSessionId) return null;
  const stamp = session._blockedScreenSince;
  if (!stamp || typeof stamp !== 'object') return null;
  const screenKind = text(stamp.screen_kind);
  if (!RESUME_BLOCKED_SCREEN_KINDS.includes(screenKind)) return null;
  const fingerprint = text(stamp.fingerprint);
  if (!fingerprint) return null; // the dedup key is the fingerprint — a stamp without one re-notifies every tick
  const at = Number(stamp.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  const nowMs = Number(now);
  if (!Number.isFinite(nowMs)) return null;
  const ageMs = nowMs - at;
  if (!(ageMs >= RESUME_BLOCKED_NOTICE_MS)) return null;
  const generation = Number.isFinite(Number(stamp.generation)) ? Number(stamp.generation) : 1;
  return {
    ticket_id: text(lane.ticketId),
    program_id: text(lane.programId),
    ctm_session_id: ctmSessionId,
    generation,
    screen_kind: screenKind,
    title: text(stamp.title) || null,
    excerpt: typeof stamp.excerpt === 'string' ? stamp.excerpt : '',
    detected_at: new Date(at).toISOString(),
    age_ms: Math.max(0, Math.round(ageMs)),
    fingerprint,
  };
}

/**
 * Has a `lane.resume_blocked` row already been written for this (program, session, generation,
 * fingerprint)? The row IS the episode — the same read shape
 * lib/program/lane-dialog-owner.js#dialogOwnerAskedFor uses. NEVER THROWS: a missing table (or a DB
 * without JSON1) reads as "never sent", so the next tick re-derives the level-triggered fact.
 * @param {object} db a better-sqlite3-style handle
 * @param {{programId:string, ctmSessionId:string, generation:number, fingerprint:string}} key
 * @returns {boolean}
 */
function resumeBlockedSentFor(db, { programId, ctmSessionId, generation, fingerprint } = {}) {
  if (!db || typeof db.prepare !== 'function' || !programId || !ctmSessionId || !fingerprint) return false;
  const gen = Number(generation);
  if (!Number.isFinite(gen)) return false;
  try {
    const row = db.prepare(
      'SELECT COUNT(*) AS n FROM program_events WHERE program_id = ? AND kind = ? '
      + "AND json_extract(payload_json, '$.ctm_session_id') = ? "
      + "AND json_extract(payload_json, '$.generation') = ? "
      + "AND json_extract(payload_json, '$.fingerprint') = ?",
    ).get(String(programId), RESUME_BLOCKED_KIND, String(ctmSessionId), gen, String(fingerprint));
    return Boolean(row) && Number(row.n) > 0;
  } catch {
    return false; // expected: no program_events table (or no JSON1) reads as "never sent"
  }
}

/**
 * The row payload: the display facts the rendered line and the EM's tool read, plus the
 * dedup key (`generation`, `fingerprint`) and the advertised keys. The keys come from the ONE key-door
 * list (lib/program/lane-dialog-owner.js#laneDialogOwnerKeys), so the notice can never advertise a key
 * the door refuses. PURE.
 * @returns {object}
 */
function resumeBlockedPayload(lane, facts) {
  return {
    kind: RESUME_BLOCKED_KIND,
    ticket_id: facts.ticket_id,
    slug: text(lane.slug),
    program_id: facts.program_id,
    ctm_session_id: facts.ctm_session_id,
    generation: facts.generation,
    screen_kind: facts.screen_kind,
    title: facts.title,
    excerpt: facts.excerpt,
    detected_at: facts.detected_at,
    age_ms: facts.age_ms,
    fingerprint: facts.fingerprint,
    keys_hint: laneDialogOwnerKeys(),
  };
}

/**
 * The watchdog step: one call per non-ended lane per tick, on the EXISTING tick (no new timer). It reads
 * the lane's live session, derives the pure fact, checks the durable dedup and writes ONE
 * `lane.resume_blocked` row to the program's EM. It never presses a key and never ends a lane — the EM's
 * `memda_program_lane_key` / `memda_program_lane_end` own that.
 * @param {object} deps `{getSession, programInfoFor, enqueueProgramEvent, store, db, log}`
 * @returns {Function} the step `(lane, stage, reports, at) => Promise<'none'|'sent'>`
 */
function createResumeBlockedStep(deps = {}) {
  const getSession = typeof deps.getSession === 'function' ? deps.getSession : null;
  const programInfoFor = typeof deps.programInfoFor === 'function' ? deps.programInfoFor : null;
  const enqueueProgramEvent = typeof deps.enqueueProgramEvent === 'function' ? deps.enqueueProgramEvent : null;
  const store = typeof deps.store === 'function'
    ? deps.store
    : (deps.store && typeof deps.store.mutate === 'function' ? deps.store.mutate : null);
  const dbReader = typeof deps.db === 'function' ? deps.db : (deps.db ? () => deps.db : null);
  const log = deps.log && typeof deps.log === 'object' ? deps.log : console;

  return async function resumeBlockedStep(lane, stage, reports, at) {
    if (!lane || lane.ended) return 'none';
    if (!lane.programId || !lane.ticketId || !lane.ctmSessionId) return 'none';
    if (!getSession) return 'none'; // no session reader: no stamp to read, so nothing to report
    const session = callSafely(() => getSession(String(lane.ctmSessionId)));
    if (!session) return 'none';
    const facts = resumeBlockedFacts({ lane, session, now: Number(at) });
    if (!facts) return 'none';
    const db = dbReader ? callSafely(() => dbReader()) : null;
    if (resumeBlockedSentFor(db, {
      programId: facts.program_id,
      ctmSessionId: facts.ctm_session_id,
      generation: facts.generation,
      fingerprint: facts.fingerprint,
    })) return 'none'; // ONE per (session, generation, fingerprint — across ticks AND restarts
    const program = programInfoFor ? callSafely(() => programInfoFor(lane.programId)) : null;
    const emSessionId = text(program && program.emCtmSessionId);
    if (!emSessionId) return 'none'; // no EM to address: nothing to write, and the next tick re-derives it
    if (!enqueueProgramEvent || !store) {
      log.error(`[program-watchdog] lane ${lane.ticketId} resume-blocked notice not sent: no program-event writer is wired`);
      return 'none';
    }
    try {
      await enqueueProgramEvent(store, lane.programId, emSessionId, RESUME_BLOCKED_KIND, resumeBlockedPayload(lane, facts), Number(at));
    } catch (error) {
      // REPORT: no row was written, so the next tick re-derives the same level-triggered fact — never a
      // lost screen.
      log.error(`[program-watchdog] lane ${lane.ticketId} resume-blocked notice failed:`, (error && error.message) || error);
      return 'none';
    }
    log.info(`[program-watchdog] lane ${lane.ticketId} resume-blocked notice sent (${facts.screen_kind}, ${Math.round(facts.age_ms / 1000)}s): ${facts.fingerprint}`);
    return 'sent';
  };
}

/**
 * The production readers the step is built over — the ONE lazy session reader the sibling dialog step
 * uses, plus the DB handle the durable dedup reads. Built in lib/program/watchdog-wiring.js and spread
 * into createWatchdog's deps, so the step is wired exactly like `laneDialogOwner`.
 * @param {{getSession?:Function, db?:Function, now?:Function, log?:object}} [deps]
 * @returns {{getSession:Function|null, db:Function|null, now:Function, log:object}}
 */
function createLaneResumeBlockedDeps({ getSession, db, now, log } = {}) {
  return {
    getSession: typeof getSession === 'function' ? getSession : null,
    db: typeof db === 'function' ? db : null,
    now: typeof now === 'function' ? now : Date.now,
    log: log && typeof log === 'object' ? log : console,
  };
}

module.exports = {
  RESUME_BLOCKED_NOTICE_MS,
  RESUME_BLOCKED_KIND,
  RESUME_BLOCKED_SCREEN_KINDS,
  resumeBlockedFacts,
  resumeBlockedSentFor,
  resumeBlockedPayload,
  createResumeBlockedStep,
  createLaneResumeBlockedDeps,
};
