'use strict';

// The OWNER FALLBACK — the dialog an EM never answered becomes ONE owner
// question after `LANE_DIALOG_OWNER_MS` (15 min).
//
// WHY THIS MODULE EXISTS, AND WHY IT IS PURE-LOOKING. Three callers need the same three things and
// none of them can own them: `lib/program/watchdog-lane-steps.js` is at its own-line budget (the step
// is a factory of its own), `lib/program/watchdog-wiring.js` is at its file-size ceiling (the
// production readers are built here, like lib/program/lane-key.js builds the ledger's dialog fact),
// and the TEXTS are the spec's own words, which a test must be able to assert verbatim without standing
// up a watchdog. So: the two texts, the age bound, the durable receipt read and the production dep
// builder live here, and the step/its wiring stay one call each.
//
// THE FOUR RULES THIS MODULE OWNS
//   * Age.         A dialog wait on a program lane that has been unanswered for `LANE_DIALOG_OWNER_MS`
//                  is the owner's business. The age is measured from the DETECTION stamp the wait was
//                  raised with (`session._blockingDialog.detected_at`), never from the lane's last
//                  output: a dialog is a screen that stopped moving, not a lane that went quiet.
//   * Once.        ONE question per `dialog_id`, across ticks AND restarts. The dedup is the durable
//                  `lane.dialog_owner_asked` program-event receipt (`dialogOwnerAskedFor`) — the same
//                  "the row IS the episode" shape the key budget counts from — because this process
//                  restarts often and an in-memory Set would ask the owner again every boot.
//   * Text.        The two sentences the renderer composes, carrying the lane, the excerpt and the keys
//                  the EM could send. The key list is DERIVED from the key door's closed set
//                  (lib/program/lane-key.js#KEYS), so the question can never advertise a key the door
//                  would refuse.
//   * Fit.         The owner-question surface accepts 20..1000 chars of text and <= 300 of
//                  `how_to_answer` (lib/program/owner-questions.js). An excerpt is up to 1,200 chars,
//                  so the composed text is CLAMPED — and clamped so that the two sentences survive:
//                  the excerpt is what gives way, never the lane or the key set.
//
// NOTHING HERE READS THE RUNTIME OR WRITES. `createLaneDialogOwnerDeps` closes over injected readers
// only (the session getter, the core handle, the owner-question instance and the status-ledger verdict)
// so this module stays testable in isolation, and the step that uses them is
// lib/program/watchdog-lane-steps.js#createLaneDialogOwnerStep. The em-held step
// (lib/program/em-held-owner.js#createEmHeldOwnerStep) spreads the SAME bundle, which is why the
// status-ledger reader is built here beside the program reader the two steps already share.

const { RIDE_HOLD_MS } = require('./events');
const { KEYS } = require('./lane-key');
const { getProgram, getProgramLabel } = require('./store-read');
const { OWNER_QUESTION_TEXT_MAX, HOW_TO_ANSWER_MAX, ASK_MAX } = require('./owner-questions');
// The box's OWN truth about a session that runs here — its ACTIVE
// `origin='launched'` claim (lib/program/lane-approvals.js#activeClaimOf). Reused, never re-spelled.
const { activeClaimOf } = require('./lane-approvals');

/**
 * How long a dialog may hold a program lane before its owner is asked. 15 min — longer than
 * the EM's own 10 min lane-question window (the EM gets its chance first, through the ledger's
 * `lane_blocked_dialog` row and the key door), and far shorter than the hours a lane can otherwise
 * lose while it waits.
 * @type {number}
 */
const LANE_DIALOG_OWNER_MS = 15 * 60e3;

/** The durable receipt kind: one `program_events` row per (program, dialog_id) the owner was asked about. */
const DIALOG_OWNER_ASKED_KIND = 'lane.dialog_owner_asked';

/**
 * The KEYS the question advertises, in the door's own order (lib/program/lane-key.js#KEYS), with
 * the nine digits collapsed to `1-9` — the door's enum spelled the way a sentence reads. Derived, never
 * hand-written, so the question cannot drift from what `memda_program_lane_key` accepts.
 * @returns {string} e.g. `enter / esc / up / down / tab / space / y / n / 1-9`
 */
function laneDialogOwnerKeys() {
  const named = KEYS.filter((key) => !/^[1-9]$/.test(key));
  return `${named.join(' / ')} / 1-9`;
}

// What the head sentence says about the
// screen, per kind. The generic (em_then_owner) kinds — `dialog`, `outside_read`, `model_switch`,
// `hooks_review` — keep the generic sentence the renderer composes, so
// every existing caller and test is unchanged. An OWNER-tier kind has no EM answer to describe, so it
// says WHO the screen belongs to instead of how long an EM has had it; the folder-trust pair also
// carries the policy refusal's own reason (`path_not_trusted`, `caret_unknown`, …) — an enum token,
// never a path and never a screen excerpt (a path stays out of every surface).
const KIND_PREDICATE = Object.freeze({
  login: "is on Claude Code's login screen",
  settings_trust: 'is asking whether to trust the settings in this program',
  folder_trust_foreign: "could not be answered by CTM's folder-trust policy",
  folder_trust_policy_failed: "could not be answered by CTM's folder-trust policy",
});

/** The folder-trust kinds whose sentence names the refusal reason in parentheses. */
const REASON_KINDS = Object.freeze(['folder_trust_foreign', 'folder_trust_policy_failed']);

/** The per-kind head predicate, or the generic sentence when the kind names no sentence. */
function _headPredicate(kind, minutes, reason) {
  const named = Object.prototype.hasOwnProperty.call(KIND_PREDICATE, kind) ? KIND_PREDICATE[kind] : null;
  if (!named) return `has been blocked on this dialog for ${minutes} min`;
  const why = String(reason || '').trim();
  if (!why || !REASON_KINDS.includes(kind)) return named;
  return `${named} (${why})`;
}

/**
 * The question text CTM composes: a head sentence naming the lane, the program and how long the dialog
 * has been blocked, then the excerpt, then a tail sentence naming the keys the EM can send and asking
 * which one to send.
 *
 * The excerpt yields to the 1,000-char ceiling first (an excerpt is up to 1,200 chars), and
 * the head and tail sentences are never cut: a question that lost its lane or its key list would be
 * unanswerable, while a clipped excerpt is still the dialog's own first lines.
 *
 * `kind` swaps the head predicate for the screen's own sentence and, for the folder-trust
 * pair, names the refusal `reason`. Both are optional — no kind (or a generic kind) keeps the
 * sentence above byte for byte.
 * PURE.
 * @param {{slug?:string, programLabel?:string, ageMin?:number, excerpt?:string, keys?:string,
 *   kind?:string, reason?:string}} args
 * @returns {string} 20..1,000 chars — the owner-question surface's own range
 */
function laneDialogOwnerText({ slug = '', programLabel = '', ageMin = 0, excerpt = '', keys = null, kind = '', reason = '' } = {}) {
  const lane = String(slug || '').trim() || 'unknown';
  const program = String(programLabel || '').trim() || 'unknown';
  const minutes = Number.isFinite(Number(ageMin)) ? Math.max(0, Math.round(Number(ageMin))) : 0;
  const head = `Lane ${lane} (program ${program}) ${_headPredicate(String(kind || ''), minutes, reason)}:`;
  const tail = `Its EM can send: ${keys || laneDialogOwnerKeys()}. Which key should it send?`;
  let body = String(excerpt === undefined || excerpt === null ? '' : excerpt).trim();
  const budget = OWNER_QUESTION_TEXT_MAX - head.length - tail.length - 4; // two '\n\n' separators
  if (budget <= 1) return `${head}\n\n${tail}`.slice(0, OWNER_QUESTION_TEXT_MAX);
  if (body.length > budget) body = `${body.slice(0, budget - 1).trimEnd()}…`;
  return body ? `${head}\n\n${body}\n\n${tail}` : `${head}\n\n${tail}`;
}

/**
 * The ONE line telling the
 * owner what an answer looks like. No key is sent by CTM, so this says who sends it, and it says
 * the question is asked once — the owner should not expect a nag. The owner answers HERE (the EM's
 * own session) or on the card the EM owns; the owner is never sent to the lane session or tab. PURE.
 * @returns {string} <= 300 chars — the surface's own `how_to_answer` ceiling
 */
function laneDialogOwnerHowToAnswer() {
  return 'Answer here or on the card; the EM sends the key with memda_program_lane_key (enter, esc, a '
    + 'direction, tab, space, y, n or a digit). CTM asks about one dialog once.';
}

/** The screen each kind names in the ask, or `the screen` for a kind with no sentence of its own. */
const ASK_SUBJECT = Object.freeze({
  login: "Claude Code's login screen",
  settings_trust: 'the settings-trust prompt',
  folder_trust_foreign: 'the folder-trust prompt',
  folder_trust_policy_failed: 'the folder-trust prompt',
});

/** Collapse to one line and clip to `budget`, spending the ellipsis INSIDE the budget. PURE. */
function _askLabel(raw, budget) {
  const clean = String(raw === undefined || raw === null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (clean.length <= budget) return clean;
  return budget > 0 ? `${clean.slice(0, budget - 1).trimEnd()}…` : '';
}

/**
 * The ONE line the owner answers for this producer — the screen lane <slug> is stuck on,
 * cleared by telling its EM which key to send. It names the lane and, when the raise carried one, the
 * screen's own kind; any label is clipped so the whole ask stays <= ASK_MAX. What it offers is what
 * laneDialogOwnerHowToAnswer() above accepts — a key for the lane's EM, chosen here or on the card the
 * EM owns — never a choice that builder does not name. PURE.
 * @param {{slug?:string, kind?:string}} args
 * @returns {string} 12..200 chars, one line, ending in "?"
 */
function laneDialogOwnerAsk({ slug = '', kind = '' } = {}) {
  const subject = ASK_SUBJECT[String(kind || '').trim()] || 'the screen';
  const head = `Can you clear ${subject} blocking lane `;
  const lane = _askLabel(slug, ASK_MAX - head.length - 1) || 'unknown';
  return `${head}${lane}?`;
}

/**
 * The dedup read: has the owner already been asked about THIS dialog on this program? Counted from
 * the durable `lane.dialog_owner_asked` rows, so a CTM restart, a watchdog re-creation or a second
 * process re-derives the same answer instead of asking again.
 *
 * NEVER THROWS: no handle, no `program_events` table or no JSON1 reads as "not asked yet" — the
 * caller's next clause is the 15-min age, so an unreadable store cannot become a question about
 * everything.
 * @param {object} db an open core handle
 * @param {string} programId
 * @param {string} dialogId
 * @returns {boolean}
 */
function dialogOwnerAskedFor(db, programId, dialogId) {
  if (!db || typeof db.prepare !== 'function' || !programId || !dialogId) return false;
  try {
    const row = db.prepare(
      'SELECT COUNT(*) AS n FROM program_events WHERE program_id = ? AND kind = ? '
      + "AND json_extract(payload_json, '$.dialog_id') = ?",
    ).get(String(programId), DIALOG_OWNER_ASKED_KIND, String(dialogId));
    return Boolean(row) && Number(row.n) > 0;
  } catch {
    return false; // expected: no program_events table (or no JSON1) reads as "never asked"
  }
}

/**
 * The receipt WRITE, through the same program-event op every other watchdog producer uses
 * (`deps.mutate('programEventEnqueue', …)`). The target is the lane's own session: the row is the
 * record of a question ABOUT this lane, and naming the lane gives the owner pill (and the reminder
 * frame it renders) the tab the dialog is actually on.
 *
 * The HOLD is `RIDE_HOLD_MS`: a receipt must never wake anyone. The rule asks for a record, not a notice —
 * the owner question itself is the delivery — so the row rides out like every ride fact and is read
 * on a later program call.
 *
 * NEVER THROWS: the question has already been opened by the time this runs; a failed receipt write is
 * REPORTED and the caller keeps its `asked` answer. A store good enough to open the question is good
 * enough to write this row, and the worst case is one repeated question after a store hiccup — far
 * cheaper than a lane whose owner is never asked at all.
 * @param {{mutate:Function, programId:string, sessionId:string, payload:object, at:number,
 *   log?:object}} args
 * @returns {Promise<boolean>} true when the receipt row was written
 */
async function appendDialogOwnerReceipt({ mutate, programId, sessionId, payload, at, log = console }) {
  if (typeof mutate !== 'function' || !programId || !sessionId) return false;
  try {
    await mutate('programEventEnqueue', {
      programId,
      targetCtmSessionId: String(sessionId),
      kind: DIALOG_OWNER_ASKED_KIND,
      payloadJson: JSON.stringify(payload),
      nextRetryAtMs: at + RIDE_HOLD_MS,
      createdAtMs: at,
    });
    return true;
  } catch (error) {
    log.error(`[program-watchdog] lane dialog owner receipt ${programId} failed:`, (error && error.message) || error);
    return false; // REPORT: the question is open; the worst case is one repeat after a store hiccup
  }
}

/**
 * The production readers the step needs, built ONCE here so
 * `lib/program/watchdog-wiring.js` (at its file-size ceiling) can spread three keys instead of growing
 * three readers inline. Every reader is optional and an absent one is "no evidence this tick":
 *
 *   * `dialogDetectedAtMs(sessionId)` — the clock: `session._blockingDialog.detected_at`, set by the
 *     reconcile path when the wait was raised (server/parts/30-wait-state.js). A session with no dialog,
 *     or one whose stamp is missing/NaN, answers null — no age, so no question this tick.
 *   * `programInfoFor(programId)` — the program's display label (one name rule) and its EM
 *     session: the two things the question text and the asker need.
 *     Read through lib/program/store-read.js#getProgram (the same reader the rest of the program
 *     modules use), so this module owns no SQL of its own.
 *   * `openOwnerQuestion(args)` — the producer `memda_owner_question_open` (`POST /api/owner-questions`)
 *     calls: lib/api/programs.js#ownerQuestions, a GETTER (null until the routes are configured), so it
 *     is read at call time and a late `configure()` is still honoured. Absent → the step reports
 *     `store_unavailable` and asks nobody.
 *   * `verdictOf(sessionId)` — the EM's
 *     status-ledger verdict (`{status, reason}`), read through the SAME `S._statusLedgerVerdict` the park
 *     wiring reads (lib/program/park-wiring.js:353) via the injected session getter — never the raw
 *     session map. The em-held step (lib/program/em-held-owner.js#createEmHeldOwnerStep) spreads this same
 *     bundle, so wiring it here is what makes its `target_busy` sentence name the EM's real status instead
 *     of a bare "status: unknown". No session → null, so an unwired ledger still reads as
 *     "no verdict this tick".
 *   * `callHome(req)` — the box's ONE `program.call` transport
 *     (`installLaneEventRouter(S)`'s `callHome`), injected by lib/program/watchdog-wiring.js so the step
 *     can forward a remote lane's dialog raise home. Absent → the step reports `bridge_not_wired` and asks
 *     no owner (a raise that cannot be forwarded is never a local fallback).
 *   * `activeClaimFor(sessionId)` — this machine's ACTIVE launched claim for a
 *     session, so the step knows whether the dialog is on THIS machine's viewport.
 * @param {{getSession?:Function, db?:Function, ownerQuestions?:Function, statusLedgerVerdict?:Function,
 *   callHome?:Function, now?:Function, log?:object}} deps
 * @returns {{dialogDetectedAtMs:Function, programInfoFor:Function, openOwnerQuestion:Function,
 *   verdictOf:Function, callHome:Function|null, activeClaimFor:Function|null}}
 */
function createLaneDialogOwnerDeps({ getSession, db, ownerQuestions, statusLedgerVerdict, callHome, now, log = console } = {}) {
  const readSession = typeof getSession === 'function' ? getSession : null;
  const readDb = typeof db === 'function' ? db : null;
  const questionsGetter = typeof ownerQuestions === 'function' ? ownerQuestions : null;
  const readVerdict = typeof statusLedgerVerdict === 'function' ? statusLedgerVerdict : null;
  const forwardCallHome = typeof callHome === 'function' ? callHome : null;
  const clock = typeof now === 'function' ? now : Date.now;

  function dialogDetectedAtMs(sessionId) {
    if (!readSession || !sessionId) return null;
    const session = readSession(String(sessionId));
    const dialog = session && session._blockingDialog;
    if (!dialog || typeof dialog !== 'object') return null;
    const at = Number(dialog.detected_at);
    return Number.isFinite(at) && at > 0 ? Math.trunc(at) : null;
  }

  function programInfoFor(programId) {
    const handle = readDb ? readDb() : null;
    if (!handle || !programId) return null;
    const program = getProgram(handle, programId);
    if (!program) return null;
    return {
      // The ONE name rule (lib/program/store-read.js#getProgramLabel), so the owner reads the same
      // program name the board and every notice print — never a second label CTM invents here.
      label: getProgramLabel(handle, programId),
      emCtmSessionId: program.emCtmSessionId ? String(program.emCtmSessionId) : null,
    };
  }

  async function openOwnerQuestion(args) {
    const questions = questionsGetter ? questionsGetter() : null;
    if (!questions || typeof questions.open !== 'function') return { ok: false, code: 'store_unavailable' };
    return questions.open(args);
  }

  function verdictOf(sessionId) {
    if (!readSession || !readVerdict || !sessionId) return null;
    const session = readSession(String(sessionId));
    if (!session) return null;
    return readVerdict(session, clock()) || null;
  }

  /** This machine's ACTIVE `origin='launched'` claim for a session, or null. NEVER THROWS. */
  function activeClaimFor(sessionId) {
    const handle = readDb ? readDb() : null;
    if (!handle || !sessionId) return null;
    return activeClaimOf(handle, String(sessionId));
  }

  return { dialogDetectedAtMs, programInfoFor, openOwnerQuestion, verdictOf, callHome: forwardCallHome, activeClaimFor };
}

module.exports = {
  LANE_DIALOG_OWNER_MS,
  DIALOG_OWNER_ASKED_KIND,
  laneDialogOwnerKeys,
  laneDialogOwnerText,
  laneDialogOwnerHowToAnswer,
  laneDialogOwnerAsk,
  dialogOwnerAskedFor,
  appendDialogOwnerReceipt,
  createLaneDialogOwnerDeps,
  // Re-exported so a caller (or a test) pins the SAME ceiling this module clamps against, rather than
  // re-spelling the number the owner-question surface enforces.
  OWNER_QUESTION_TEXT_MAX,
  HOW_TO_ANSWER_MAX,
};
