'use strict';

// The
// RESTART-STRAND step — one step in the 60 s watchdog tick that makes "a waiting lead is never stranded
// by a restart" true.
//
// THE SCAR. After a restart the lead's only wake is its worker's terminal event. The worker's host
// was adopted, but its work never reached a terminal state, so nothing woke the lead: it waited on a
// worker that would never report. The check notices exactly that — a delegated worker row with
// `terminal_at IS NULL` created before this boot that has made no progress since the boot.
//
// Two dispositions, one per row:
//   (a) the worker session is ABSENT or EXITED → stamp it terminal `failed` with
//       `failure_json.class = 'restart_lost'` plus the boot's `startedBecause`, through the EXISTING
//       terminal-stamp path (`stampTerminal`), so the lead's normal wake fires;
//   (b) the worker is LIVE but has produced no provider request and no tool call for
//       `WORKER_RESTART_STALL_MS` since the boot → send the worker ONE continue nudge; if there is still
//       no progress after another `WORKER_RESTART_STALL_MS`, wake the lead with the notice.
// Each worker gets AT MOST one nudge and one lead notice per boot (module memory).
//
// The module is deps-injected and NEVER THROWS; nothing happens before `bootRestoreSettled()`.
// The stall values are injectable so a test runs in milliseconds while the source default stays 600 000.

/** No provider request / tool call for this long since the boot reads as stalled. */
const WORKER_RESTART_STALL_MS = 600_000;
/** The failure class this check stamps. Part of the closed failure vocabulary. */
const RESTART_LOST_CLASS = 'restart_lost';

/** The lead notice, verbatim. `{id}`/`{title}`/`{at}`/`{cause}` are the only substitutions. */
function workerStrandNoticeText({ id, title, at, cause }) {
  return `Your worker ${String(id == null ? '' : id)} (${String(title == null ? '' : title)})`
    + ` has made no progress since CTM restarted at ${String(at == null ? '' : at)} (${String(cause == null ? '' : cause)}).`
    + ' Resume it with memda_resume_worker or stop it.';
}

/** The worker nudge — "same text shape as the lead notice", pointed at the worker's own task. */
function workerRestartNudgeText({ at, cause, title }) {
  return `CTM on this machine restarted at ${String(at == null ? '' : at)} (${String(cause == null ? '' : cause)}).`
    + ` Your worker ${String(title == null ? '' : title)} made no progress since then.`
    + ' Continue from where you stopped; report your outcome when the task is done.';
}

/**
 * @param {object} deps
 * @param {Function} deps.listStrandedWorkers () => worker[] | Promise<worker[]> — rows with
 *   `terminal_at IS NULL` created before this boot; each `{ctmSessionId, parentCtmSessionId, title,
 *   generation, createdAtMs}`.
 * @param {Function} deps.workerLiveness (sessionId) => 'absent'|'exited'|'live' (the caller's reader).
 * @param {Function} deps.stampTerminal (worker, failure) => Promise|void — the EXISTING terminal stamp
 *   (lib/session-create/delegate-worker#markWorkerTerminal), called with
 *   `{failure: {class:'restart_lost', startedBecause, at}}`.
 * @param {Function} [deps.nudgeWorker] (worker, text) => Promise — one continue nudge, same delivery as
 *   a lane resume.
 * @param {Function} [deps.noticeLead] (worker, text) => Promise — the lead notice, same delivery
 *   the hook wake uses.
 * @param {Function} [deps.lastProgressMs] (worker) => number — the last provider-request/tool-call ms.
 * @param {Function} [deps.now] () => ms.
 * @param {Function} [deps.log] (line) => void.
 * @param {Function} [deps.bootRestoreSettled] () => boolean.
 * @param {number} [deps.bootMs] the boot instant (ms) — the stall window starts here.
 * @param {string} [deps.bootAt] the boot's human `at`.
 * @param {object} [deps.bootCause] the boot's `startedBecause`.
 * @param {number} [deps.stallMs] injectable stall window (default 600 000).
 * @param {object} [deps.flags] {boolFlag} — injectable for tests.
 */
function createWorkerRestartStrandStep(deps = {}) {
  const { listStrandedWorkers, workerLiveness, stampTerminal } = deps;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const bootRestoreSettled = typeof deps.bootRestoreSettled === 'function' ? deps.bootRestoreSettled : () => true;
  const stallMs = Number.isFinite(Number(deps.stallMs)) ? Number(deps.stallMs) : WORKER_RESTART_STALL_MS;
  const bootMs = Number.isFinite(Number(deps.bootMs)) ? Number(deps.bootMs) : Number(deps.bootAt ? Date.parse(deps.bootAt) : 0) || 0;
  const flags = deps.flags && typeof deps.flags.boolFlag === 'function' ? deps.flags : require('./env-flags');
  // Per-boot memory (module lifetime = process generation): at most one nudge + one notice per worker.
  const nudged = new Set();
  const noticed = new Set();

  function causeText() {
    const cause = deps.bootCause;
    if (!cause) return 'unknown';
    if (typeof cause === 'string') return cause;
    return String(cause.kind || cause.reason || 'unknown');
  }

  function lastProgress(worker) {
    if (typeof deps.lastProgressMs !== 'function') return 0;
    try {
      const value = Number(deps.lastProgressMs(worker));
      return Number.isFinite(value) ? value : 0;
    } catch (error) {
      // REPORT: a progress read that throws must not turn into a nudge/notice storm; treat as unknown.
      log(`[worker-strand] progress read failed for ${worker && worker.ctmSessionId}: ${(error && error.message) || error}`);
      return 0;
    }
  }

  function bootAge(at) {
    return bootMs > 0 ? at - bootMs : 0;
  }

  /**
   * One pass. Returns counts and the ids it acted on (a test reads them).
   * @param {number} [at]
   */
  async function run(at = now()) {
    const outcome = { ran: false, reason: '', stamped: [], nudged: [], noticed: [] };
    if (flags.boolFlag('CTM_WORKER_RESTART_STRAND', true) === false) {
      outcome.reason = 'flag_off';
      return outcome;
    }
    if (!bootRestoreSettled()) {
      outcome.reason = 'boot_restore_pending';
      return outcome;
    }
    outcome.ran = true;
    if (typeof listStrandedWorkers !== 'function' || typeof workerLiveness !== 'function') {
      outcome.reason = 'unwired';
      return outcome;
    }
    let workers = [];
    try {
      workers = (await listStrandedWorkers()) || [];
    } catch (error) {
      // REPORT: a store walk that throws is the tick's problem; no worker is touched this tick.
      log(`[worker-strand] worker list failed: ${(error && error.message) || error}`);
      outcome.reason = 'list_failed';
      return outcome;
    }
    for (const worker of workers) {
      if (!worker || !worker.ctmSessionId) continue;
      const id = String(worker.ctmSessionId);
      let liveness = 'live';
      try { liveness = String(workerLiveness(id) || 'live'); }
      catch (error) {
        // REPORT: an unreadable liveness skips this worker for this tick — never stamps/nudges on a guess.
        log(`[worker-strand] liveness read failed for ${id}: ${(error && error.message) || error}`);
        continue;
      }
      // (a) absent / exited → the terminal stamp, which fires the lead's normal wake.
      if (liveness === 'absent' || liveness === 'exited') {
        if (typeof stampTerminal !== 'function') { outcome.reason = 'unwired'; continue; }
        try {
          await stampTerminal(worker, {
            class: RESTART_LOST_CLASS,
            reason: `worker session ${liveness} after the CTM restart`,
            startedBecause: deps.bootCause || null,
            at: deps.bootAt || new Date(at).toISOString(),
          });
          outcome.stamped.push(id);
        } catch (error) {
          // REPORT: the stamp retries on the next tick (level-triggered), never aborts the tick.
          log(`[worker-strand] terminal stamp failed for ${id}: ${(error && error.message) || error}`);
        }
        continue;
      }
      if (liveness !== 'live') continue;
      // (b) live: no progress since the boot for one stall window → one nudge; a second window → one notice.
      const age = bootAge(at);
      if (age < stallMs) continue;
      const progress = lastProgress(worker);
      const progressed = progress > bootMs; // a provider request / tool call since the boot
      if (progressed) continue; // a worker that resumed progress gets neither nudge nor notice
      if (!nudged.has(id)) {
        nudged.add(id);
        if (typeof deps.nudgeWorker === 'function') {
          try {
            await deps.nudgeWorker(worker, workerRestartNudgeText({ at: deps.bootAt, cause: causeText(), title: worker.title }));
            outcome.nudged.push(id);
          } catch (error) {
            nudged.delete(id); // a failed nudge is retried next tick, still at most one per boot
            log(`[worker-strand] nudge to ${id} failed: ${(error && error.message) || error}`);
          }
        }
      }
      if (age >= 2 * stallMs && !noticed.has(id)) {
        noticed.add(id);
        if (typeof deps.noticeLead === 'function') {
          try {
            await deps.noticeLead(worker, workerStrandNoticeText({ id, title: worker.title, at: deps.bootAt, cause: causeText() }));
            outcome.noticed.push(id);
          } catch (error) {
            noticed.delete(id);
            log(`[worker-strand] lead notice for ${id} failed: ${(error && error.message) || error}`);
          }
        }
      }
    }
    return outcome;
  }

  return { run, _private: { nudged, noticed, workerStrandNoticeText, workerRestartNudgeText } };
}

module.exports = {
  createWorkerRestartStrandStep,
  workerStrandNoticeText,
  workerRestartNudgeText,
  WORKER_RESTART_STALL_MS,
  RESTART_LOST_CLASS,
};
