'use strict';

// The RESTORE holder.
//
// WHY THIS MODULE EXISTS. An unclean CTM exit can kill a background `sleep`/gate; Claude Code then
// resumes, writes a task-notification envelope with status `stopped` as a USER row, and sends NO
// request — no turn ever runs. CTM read that row as a human prompt
// (lib/restore-interruption-detector.js#_semanticEvent) and its gate suppressed it as "not in
// flight", so the session sat idle with its background work silently gone.
//
// is the whole reason CTM must read the transcript here: the provider wrote the record and
// delivered no request, so there is no other event to react to. says the fix is an ATTENTION:
// the same lib/attention.js record every other holder uses, delivered by the program drain
// (`raiseAttention`), telling the session what was lost and what to do about it.
//
// Two triggers, one check:
//   1. FAST PATH — server/parts/33-fire-resume.js calls `checkSession(id)` at `[resume] outcome=ready`
//      (the notification row lands just before INPUT_READY).
//   2. LEVEL-TRIGGERED FALLBACK — `sweep()` rides the router tick for every session resumed in the
//      last RESUME_WINDOW_MS, so the ordering in (1) never has to hold. Every skip it applies is
//      deliberate: past the window (an old resume is not this incident), busy (a running turn will
//      see the notification itself), or already checked at that exact `readyAt` (a re-check cannot
//      learn anything new; a NEW resume stamps a new `readyAt` and is checked again).
//
// Everything is injected, so the unit test drives the whole thing with no server, no store and no
// clock: `{ detectOffThread, raiseAttention, listRecentlyResumed, isIdle, now }`.

const { buildAttention } = require('../attention');

// "again by the router tick for sessions resumed in the last 10 min" — the same span the
// restore gate's staleness window uses, and long enough to cover a session parked right after resume.
const RESUME_WINDOW_MS = 10 * 60 * 1000;

// The detector's own reason string (lib/restore-interruption-detector.js#_reasonForSemantic). It is
// duplicated as a literal rather than imported so this module's require graph stays a pure record
// builder + the attention primitive: the detector is required by NOTHING here (it is injected).
const LOST_TASK_REASON = 'background_task_lost_without_continuation';

/**
 * deps:
 *   detectOffThread    async (sessionId) => verdict|null   the off-thread tail read
 *                      (server/parts/17-schedule-recent.js#_detectRestoreInterruptionOffThread);
 *                      resolves null/anything else when the session has no lost task
 *   raiseAttention     async (attention) => eventId|null    lib/program/events.js#raiseAttention —
 *                      idempotent per attention.id, so a re-check is a store no-op
 *   listRecentlyResumed () => [{id, readyAt}]               live sessions with a `_lastResumeReadyAt`
 *   isIdle             (id) => boolean                      the drain's own idle verdict
 *   now                () => number                         the clock (tests inject a fake)
 * @returns {{checkSession:Function, sweep:Function}}
 */
function createLostTaskAttention(deps = {}) {
  const detectOffThread = typeof deps.detectOffThread === 'function' ? deps.detectOffThread : async () => null;
  const raiseAttention = typeof deps.raiseAttention === 'function' ? deps.raiseAttention : async () => null;
  const listRecentlyResumed = typeof deps.listRecentlyResumed === 'function' ? deps.listRecentlyResumed : () => [];
  const isIdle = typeof deps.isIdle === 'function' ? deps.isIdle : () => false;
  const nowFn = typeof deps.now === 'function' ? deps.now : () => Date.now();

  function nowMs() {
    const value = Number(nowFn());
    return Number.isFinite(value) ? value : Date.now();
  }

  // `(id, readyAt)` pairs already checked. A map, not a set: a NEW resume of the same session stamps
  // a new readyAt and must be checked again (the first check may have found the transcript still
  // mid-flush). Unbounded growth is not a concern — one entry per live session id.
  const checkedAt = new Map();

  /**
   * read the one session's transcript tail off-thread and, when it ends on a lost background
   * task, raise the attention that tells the session. PURE w.r.t. its deps: the caller decides
   * whether to call it at all.
   * @param {string} sessionId
   * @returns {Promise<boolean>} true when the session's transcript carries a lost background task
   */
  async function checkSession(sessionId) {
    const id = sessionId === undefined || sessionId === null ? '' : String(sessionId);
    if (!id) return false;
    let verdict = null;
    try {
      verdict = await detectOffThread(id);
    } catch (error) {
      // REPORT: an unreadable tail (read-pool wedge, missing transcript) is not a lost task this
      // tick. The transcript is the durable record, so a later resume re-checks it.
      console.error('[lost-task-attention] detect failed:', (error && error.message) || error);
      return false;
    }
    if (!verdict || verdict.reason !== LOST_TASK_REASON) return false;
    const taskId = verdict.taskId ? String(verdict.taskId) : 'unknown';
    const summary = verdict.summary === undefined || verdict.summary === null ? '' : String(verdict.summary);
    try {
      await raiseAttention(buildAttention({
        session: id,
        source: 'restore',
        item: taskId,
        reason: 'background_task_lost',
        cause: verdict.taskId ? String(verdict.taskId) : null,
        // sentence, with the summary clause dropped when the provider wrote none (the observed
        // envelope carries `<summary>`, but a bare `<status>stopped</status>` is legal).
        detail: `Background command ${taskId} was stopped when the previous process exited${summary ? ` (${summary})` : ''}.`,
        next_step: 're-run it if it is still needed, then continue your plan.',
        continues_when: '',
        now: nowMs(),
      }));
    } catch (error) {
      // REPORT: a store/drain failure must not kill the caller's resume path; the next resume or
      // sweep tick re-raises (the attention id is deterministic, so a retry is not a duplicate).
      console.error('[lost-task-attention] raise failed:', (error && error.message) || error);
      return false;
    }
    return true;
  }

  /**
   * level-triggered fallback, one pass per router tick. Skips, in order: a session resumed
   * longer than RESUME_WINDOW_MS ago, a busy session (its own turn will process the notification),
   * and an `(id, readyAt)` already checked.
   * @returns {Promise<number[]>} the event ids enqueued by this pass (raiseAttention's own ids are
   *   not aggregated here: the router dedups per attention id, and the record — not this list — is
   *   what the drain delivers)
   */
  async function sweep() {
    const raised = [];
    const at = nowMs();
    let sessions;
    try {
      sessions = listRecentlyResumed();
    } catch (error) {
      // REPORT: the session list is a discovery step — a failure loses this tick, not the record.
      console.error('[lost-task-attention] session list failed:', (error && error.message) || error);
      return raised;
    }
    for (const entry of Array.isArray(sessions) ? sessions : []) {
      const id = entry && entry.id !== undefined && entry.id !== null ? String(entry.id) : '';
      const readyAt = Number(entry && entry.readyAt);
      if (!id || !Number.isFinite(readyAt) || readyAt <= 0) continue;
      if (at - readyAt > RESUME_WINDOW_MS) continue; // only a recent resume is this incident
      if (checkedAt.get(id) === readyAt) continue; // already checked since this exact resume
      let idle = false;
      try {
        idle = isIdle(id) === true;
      } catch (error) {
        // REPORT: an unreadable idle verdict skips the session this tick; nothing is marked checked,
        // so the next tick retries it.
        console.error('[lost-task-attention] idle read failed:', (error && error.message) || error);
        continue;
      }
      if (!idle) continue;
      checkedAt.set(id, readyAt);
      await checkSession(id);
    }
    return raised;
  }

  return { checkSession, sweep };
}

module.exports = { createLostTaskAttention, RESUME_WINDOW_MS, LOST_TASK_REASON };
