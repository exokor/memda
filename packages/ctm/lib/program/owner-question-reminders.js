'use strict';

// The REMINDER TICK. the
// delivery half — the age schedule itself (30 min, 2 h, 6 h, 24 h, then every 24 h, at most 8 per row)
// lives with the row in lib/program/owner-questions.js, which answers `dueReminders(atMs)` and books a
// reminder with `markReminded(id, atMs)`. This module owns exactly one thing: ONE pass that turns the
// rows the store says are due into the two owner-facing deliveries CTM already has —
//
//   * the browser's `waiting-for-input` frame (`reason: 'owner_question'`), the same event the idle
//     detector sends (lib/idle-notify.js ~:459-474), so the client's toast/sound/title-flash path,
//     its 30 s dedupe and its "owner is already looking at that tab" skip all apply unchanged; and
//   * the phone push, `notifyMobile({sessionId, source, createdAt, privatePreview})`, which the wiring
//     builds as the exact idle-notify pair `dispatchMobileNotification(mobileNotifications
//     notifyWaitingInput(input))` (lib/mobile-notification-dispatcher.js#notifyWaitingInput).
//
// reminders are OWNER-FACING ONLY. Nothing here writes to a terminal, a session, a lane or the
// agent's context — the "Waiting on the owner" block is how the agent hears about the question.
//
// NO CLOCK OF ITS OWN and no timer: `nowMs` is injected (default `Date.now`) and the caller owns the
// cadence (lib/program/watchdog-wiring.js rides the watchdog's 60 s beat), so a test drives the whole
// schedule with a counter and never waits on a real minute.
//
// A CLOSED ROW NEVER REMINDS: the store's own read filters `state = 'open'`, so there is
// no second close check here that could disagree with it.

const { ownerQuestionsEnabled } = require('./owner-questions');

// the snippet sizes. 160 is the banner snippet the client renders (`Question waiting: <snippet>`);
// 64 is the private preview the phone push carries (the idle-notify size, `notifyWaitingInput` own).
const SNIPPET_MAX = 160;
const PRIVATE_PREVIEW_MAX = 64;
// The banner label the client prints for this reason (public/js/terminal/runtime-21.js#onWaitingForInput).
const REMINDER_LABEL = 'Question waiting';

/** The wire snippet: the stored question clipped, never a second rendering rule. */
function clip(text, max) {
  const value = text === undefined || text === null ? '' : String(text);
  return value.length > max ? value.slice(0, max) : value;
}

/** REPORT: a reminder fault is logged and the tick moves on — keeps the row, the store keeps the count. */
function report(error, what, id) {
  console.error(`[owner-question-reminders] ${what} failed for ${id}:`, (error && error.message) || error);
}

/**
 * Build the reminder tick.
 * @param {object} deps
 * @param {() => object|null} deps.store the live owner-question instance
 *   (lib/api/programs.js#ownerQuestions, a getter — null until the routes are configured)
 * @param {(frame: object) => void} [deps.broadcast] the browser fan-out (lib/idle-notify.js's
 *   `_deps.broadcastToAll`)
 * @param {(input: object) => void} [deps.notifyMobile] one phone push, built by the caller from
 *   `dispatchMobileNotification(mobileNotifications.notifyWaitingInput(input))`
 * @param {() => number} [deps.nowMs] the clock
 * @returns {{tick: () => Promise<number>}} `tick()` answers how many reminders went out
 */
function createOwnerQuestionReminders({ store, broadcast, notifyMobile, nowMs = Date.now } = {}) {
  const readStore = typeof store === 'function' ? store : null;
  const emit = typeof broadcast === 'function' ? broadcast : null;
  const push = typeof notifyMobile === 'function' ? notifyMobile : null;
  const clock = typeof nowMs === 'function' ? nowMs : Date.now;

  /**
   * the one pass.: the flag, a store that is not wired, or a store with no `dueReminders` is a
   * plain no-op. A throw for ONE row is REPORTED and the next row still reminds (best effort: a closed
   * socket or a store hiccup must not swallow the rest of the batch).
   * @returns {Promise<number>} how many rows were reminded
   */
  async function tick() {
    if (!ownerQuestionsEnabled()) return 0;
    const questions = readStore ? readStore() : null;
    if (!questions || typeof questions.dueReminders !== 'function') return 0;
    const now = Number(clock());
    // The SAME 60 s beat re-raises a dismissed question whose
    // deadline has arrived (one successor row, never a re-open in place). Best-effort: a fault is
    // REPORTed and the reminder pass below still runs. No-op when the store predates the op.
    if (typeof questions.reraiseDue === 'function') {
      try {
        await questions.reraiseDue(now);
      } catch (error) {
        report(error, 'reraiseDue', 'the store');
      }
    }
    let due = [];
    try {
      due = questions.dueReminders(now) || [];
    } catch (error) {
      report(error, 'dueReminders', 'the store');
      return 0;
    }
    let sent = 0;
    for (const entry of due) {
      const row = entry && entry.row;
      if (!row || !row.id) continue;
      try {
        // The fingerprint is per (row, reminder number): the client's 30 s dedupe never eats a LATER
        // reminder of the same question, and a dismiss does not silence the next one.
        if (emit) {
          emit({
            type: 'waiting-for-input',
            id: row.asker_session_id,
            reason: 'owner_question',
            label: REMINDER_LABEL,
            snippet: clip(row.question, SNIPPET_MAX),
            fingerprint: `oq:${row.id}:${Number(row.remind_count || 0) + 1}`,
            liveConfirmed: true,
            timestamp: now,
          });
        }
        if (push) {
          push({
            sessionId: row.asker_session_id,
            source: 'owner-question-reminder',
            createdAt: now,
            privatePreview: clip(row.question, PRIVATE_PREVIEW_MAX),
          });
        }
        // ASYNC in production (the owner-mutation write): awaited so a slow store is not stampeded by
        // the next row, and so a failed booking is the row's own REPORT rather than a rejection.
        await questions.markReminded(row.id, now);
        sent += 1;
      } catch (error) {
        report(error, 'reminder', row.id);
      }
    }
    return sent;
  }

  return { tick };
}

module.exports = {
  createOwnerQuestionReminders,
  SNIPPET_MAX,
  PRIVATE_PREVIEW_MAX,
  REMINDER_LABEL,
};
