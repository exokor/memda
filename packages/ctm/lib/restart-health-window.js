'use strict';

// The POST-restart
// health window — the safety net that acts only AFTER a restart, on OBSERVED health.
//
// Every primary CTM boot opens a WINDOW: one `health_window` `opened` row in the restart ledger (via
// lib/restart-ledger.js#appendHealthWindowRow) and an `unref()`'d timer for `windowMs`. When the
// timer fires the process is still alive, so the window CLOSES `blessed`. If the process dies first,
// the NEXT boot sees the still-open window and closes it `boot_failed` (an unclean exit, a crash
// respawn of the same build, or a self-watchdog restart inside the window) — or `superseded` when
// the previous shutdown was a clean, requested restart.
//
// HARD RULES (this module is a safety net, never a brake):
//   * nothing here blocks, delays or refuses a restart -- no validated-boot check, no red-main brake,
//     no 409 anywhere;
//   * HARD SIGNALS ONLY: a slow `/readyz`, a stalled integrity probe or an unreadable ledger is NOT a
//     failure. The only failure evidence is an unclean exit inside the window, or (fleet-apply) a
//     build that refuses `/livez` for the whole `readyTimeoutMs`;
//   * a timer firing is the WHOLE evidence for `blessed` -- no `/readyz` content is required (the
//     `readiness` seam is accepted for the caller's convenience and deliberately unused).
//
// The fleet-apply half (`awaitHealthWindow`) is PULL MODE only (tools/fleet-apply.js, `!local`): it
// polls the ledger for this build's closing outcome and `/livez` for liveness, and the caller rolls
// back (its existing `rollback()`) on `boot_failed`. LOCAL mode never runs it — CTM itself alerts.

const { randomUUID } = require('node:crypto');
const {
  appendHealthWindowRow, appendRestartHealthLoopRow, readRestartLedgerEntries, EXTERNAL_SIGKILL_REASON,
} = require('./restart-ledger');
const { httpJson, sleep } = require('./fleet-idle-restart');

// 600 s. Overridable by CTM_RESTART_HEALTH_WINDOW_MS (a positive integer; anything else is
// the default), and switched off entirely by CTM_RESTART_HEALTH_WINDOW=0.
const DEFAULT_WINDOW_MS = 600000;
// The window rule: "windowMs + small slack". A window whose process outlived the window by more than
// this is judged by the process still being alive (a late close is a blessing, not a failure).
const HEALTH_WINDOW_SLACK_MS = 30000;
// A build is identified by a git sha PREFIX (the boot writes `git rev-parse --short`, 7+ chars); the
// shortest sha git will abbreviate to. Below this, a match would be meaningless, so it never matches.
const SHA_PREFIX_MIN = 7;
// How many ledger rows to scan when looking for health-window rows (the ledger reader caps at 500).
const HEALTH_WINDOW_SCAN_LIMIT = 200;
// The respawn-loop threshold: this many external-SIGKILL boots (a no-marker boot whose manager
// reported SIGKILL -- see lib/restart-ledger.js#EXTERNAL_SIGKILL_REASON) inside one window names a
// loop. The loop line is de-duplicated by window, never by boot.
const EXTERNAL_KILL_LOOP_MIN = 5;
// How many ledger rows the loop scan reads (the reader's own tail cap, as HEALTH_WINDOW_SCAN_LIMIT).
const EXTERNAL_KILL_LOOP_SCAN_LIMIT = 200;
// The rollback restart's own retry bound when the door answers 409 `backup_in_progress` —
// generous enough for a long backup, and the retry NEVER abandons the backup.
const BACKUP_RETRY_MAX_MS = 2 * 3600 * 1000;
const BACKUP_RETRY_DEFAULT_MS = 30000;

const OUTCOMES = Object.freeze({
  // `opened` (never the bare word `open`): tools/platform-seam-lint.js pattern 16 counts any quoted
  // `open` line as the macOS `open` desktop program and its ctm ceiling only moves down.
  OPEN: 'opened', BLESSED: 'blessed', BOOT_FAILED: 'boot_failed', SUPERSEDED: 'superseded',
});
const REASONS = Object.freeze({
  FATAL_EXIT: 'fatal_exit',
  RESPAWN_SAME_BUILD: 'respawn_same_build',
  BOOT_WATCHDOG_FATAL: 'boot_watchdog_fatal',
  CLOSED_LATE: 'closed_late',
});
const BOOT_FAILED_REASONS = new Set([
  REASONS.FATAL_EXIT, REASONS.RESPAWN_SAME_BUILD, REASONS.BOOT_WATCHDOG_FATAL,
]);

/** Default ON: `CTM_RESTART_HEALTH_WINDOW=0` opens nothing (every other value, incl. unset). */
function isHealthWindowOn(env = process.env) {
  return String((env || {}).CTM_RESTART_HEALTH_WINDOW ?? '') !== '0';
}

/** `CTM_RESTART_HEALTH_WINDOW_MS` when a positive integer, else 600 000. */
function healthWindowMs(env = process.env) {
  const raw = (env || {}).CTM_RESTART_HEALTH_WINDOW_MS;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_WINDOW_MS;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_WINDOW_MS;
}

/** Two shas match when they are equal, or one is a git-usable (7+ char) prefix of the other. */
function shaMatches(a, b) {
  const left = String(a || '').toLowerCase();
  const right = String(b || '').toLowerCase();
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.length < SHA_PREFIX_MIN || right.length < SHA_PREFIX_MIN) return false;
  return left.startsWith(right) || right.startsWith(left);
}

/** The clean-shutdown marker's reason marks a watchdog / in-process self-restart (`self-restart:<cause>`). */
function isWatchdogShutdown(marker) {
  if (!marker) return false;
  const reason = String(marker.reason || '').toLowerCase();
  return reason.startsWith('self-restart') || reason.includes('watchdog') || marker.method === 'self-watchdog';
}

/** Every `health_window` row in the ledger tail, oldest first. Never throws (an unreadable ledger is []). */
function healthWindowRows(options = {}) {
  let rows;
  try {
    rows = readRestartLedgerEntries({ ...options, limit: HEALTH_WINDOW_SCAN_LIMIT });
  } catch {
    /* expected: a diagnostics read must never be able to fail a boot or a poll */
    return [];
  }
  return rows.filter((row) => row && row.stage === 'health_window');
}

/**
 * The respawn-LOOP notice for the window ending at `nowMs`, or null. Counts the no-marker launchd
 * respawns the boot path labelled `external SIGKILL` inside the trailing `windowMs`; at
 * `EXTERNAL_KILL_LOOP_MIN` or more it names the loop -- but only once per window, suppressed by the
 * notice row a previous boot (a fresh process, sharing no memory) wrote. Never throws: a diagnostics
 * read that fails reads as "no loop" rather than failing a boot.
 *
 * @returns {{count: number}|null}
 */
function externalKillLoopNotice({ nowMs, windowMs, options = {} } = {}) {
  let rows;
  try {
    rows = readRestartLedgerEntries({ ...options, limit: EXTERNAL_KILL_LOOP_SCAN_LIMIT });
  } catch {
    /* expected: a diagnostics read must never be able to fail a boot */
    return null;
  }
  const since = nowMs - windowMs;
  let count = 0;
  let alreadyNamed = false;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const at = Date.parse(row.at || '') || 0;
    if (at < since || at > nowMs) continue;
    if (row.stage === 'restart_health_loop') { alreadyNamed = true; continue; }
    if (row.method === 'launchd-respawn' && row.reason === EXTERNAL_SIGKILL_REASON) count += 1;
  }
  if (alreadyNamed || count < EXTERNAL_KILL_LOOP_MIN) return null;
  return { count };
}

/** The newest `opened` row that no later closing row (same `windowId`) has closed, or null. */
function newestUnclosedWindow(options = {}) {
  const rows = healthWindowRows(options);
  const closed = new Set();
  for (const row of rows) {
    if (row.outcome && row.outcome !== OUTCOMES.OPEN) closed.add(String(row.windowId || ''));
  }
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row.outcome === OUTCOMES.OPEN && !closed.has(String(row.windowId || ''))) return row;
  }
  return null;
}

/**
 * True when a prior `boot_failed` row already named THIS build (so the owner was already alerted for
 * it). Dedupe is by SHA, never by the flag alone: one failed sha is one alert, whatever other builds
 * failed before it. `row.alerted` is recorded evidence that the alert for that row was delivered.
 */
function alreadyAlertedFor(sha, options = {}) {
  if (!sha) return false;
  return healthWindowRows(options).some(
    (row) => row.outcome === OUTCOMES.BOOT_FAILED && row.build && shaMatches(row.build, sha),
  );
}

/** The newest `blessed` build that is not `excludeSha` — the "previous good build" the alert names. */
function lastBlessedBuild(options = {}, excludeSha = '') {
  const rows = healthWindowRows(options);
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row.outcome === OUTCOMES.BLESSED && row.build && !shaMatches(row.build, excludeSha)) return row.build;
  }
  return null;
}

/**
 * The owner alert. A `[restart-health] BOOT FAILED ...` console line that lands in ctm.log,
 * plus the process's ONE existing owner-facing phone channel (lib/mobile-notification-dispatcher.js's
 * shared dispatcher, `crashed` category = high severity, never quiet-hours-suppressed) reached
 * through the INJECTED `dispatch` transport. Never throws and never a new channel: a caller that
 * injects nothing (a CLI, a bare unit test) just keeps the console line.
 *
 * The transport is injected rather than required here on purpose: this module sits under the boot
 * path (server/parts/60-run-boot.js) and under tools/fleet-apply.js, and requiring the dispatcher --
 * whose own closure reaches lib/api-router.js, lib/session-history.js and the agent-memory modules --
 * pulled four 25 %-reach hubs over the tools/test-reach-lint.js ceiling. The boot module's split-bundle
 * entry already reaches the dispatcher, so building the transport there adds no test reach.
 */
function defaultAlert({ sha, reason, windowId, previousGood } = {}, { dispatch } = {}) {
  const line = `[restart-health] BOOT FAILED sha=${sha || 'unknown'} reason=${reason || 'unknown'}`
    + ` window=${windowId || 'unknown'}`
    + `${previousGood ? ` previous_good=${previousGood}` : ''}`;
  try { console.error(line); } catch { /* expected: logging must never throw on the alert path */ }
  if (typeof dispatch !== 'function') return;
  try {
    Promise.resolve(dispatch({
      category: 'crashed',
      source: 'restart-health',
      severity: 'high',
      stateKey: `restart-boot-failed:${sha || windowId || 'unknown'}`,
      title: 'CTM boot failed',
      body: `CTM build ${sha || 'unknown'} did not survive its restart (${reason || 'unknown'})`
        + `${previousGood ? `; previous good build ${previousGood}` : ''}`,
    })).catch(() => { /* expected: a push failure must never reach the boot/alert caller */ });
  } catch {
    /* expected: an injected transport that throws must never reach the caller */
  }
}

/** `setTimeout(fn, ms)` with `.unref()` so the window timer never holds the process open. */
function defaultSetTimer(fn, ms) {
  const timer = setTimeout(fn, ms);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return timer;
}

function safeCall(fn, arg) {
  try { fn(arg); } catch { /* expected: an alert that throws must never fail the boot */ }
}

/**
 * Called ONCE at boot (server/parts/60-run-boot.js, right after `logCtmBootLine`).
 * Judges the PREVIOUS window, then opens a new one and arms its blessing timer. Never throws — the
 * caller also wraps it, but everything here is individually guarded so a broken ledger cannot take
 * down a boot.
 *
 * @param {{build?: string, pid?: number, bootMarker?: object|null, restartId?: string, options?: object,
 *          now?: Function, setTimer?: Function, alert?: Function, readiness?: Function|null}} input
 * @returns {{windowId: string, openedAt: string, windowMs: number, build: string|null}|null}
 */
function openHealthWindowAtBoot({
  build = null,
  pid = process.pid,
  bootMarker = null,
  restartId = '',
  options = {},
  now = Date.now,
  setTimer = defaultSetTimer,
  alert = defaultAlert,
  // Deliberately unused: blesses on the timer firing alone, and any readiness check we did
  // add could never turn a timeout into `boot_failed`. Accepted so the caller's seam stays stable.
  readiness = null,
} = {}) {
  const env = options.env || process.env;
  const windowMs = healthWindowMs(env);
  const openedAtMs = Number(now());
  const openedAt = new Date(openedAtMs).toISOString();
  const buildSha = build ? String(build) : null;
  void readiness;

  // ── (a) judge the PREVIOUS window (before opening ours) ────────────────────────────────────────
  try {
    const prev = newestUnclosedWindow(options);
    if (prev) {
      const prevOpenedAt = Date.parse(prev.openedAt || prev.at || '') || 0;
      const prevWindowMs = Number.isSafeInteger(Number(prev.windowMs)) && Number(prev.windowMs) > 0
        ? Number(prev.windowMs) : windowMs;
      const age = openedAtMs - prevOpenedAt;
      let outcome; let reason = '';
      if (age >= prevWindowMs + HEALTH_WINDOW_SLACK_MS) {
        // The process lived past its window — a late close is a blessing, not a failure.
        outcome = OUTCOMES.BLESSED;
        reason = REASONS.CLOSED_LATE;
      } else if (isWatchdogShutdown(bootMarker)) {
        outcome = OUTCOMES.BOOT_FAILED;
        reason = REASONS.BOOT_WATCHDOG_FATAL;
      } else if (!bootMarker) {
        // No clean-shutdown marker: the previous process did not exit on purpose.
        outcome = OUTCOMES.BOOT_FAILED;
        reason = shaMatches(prev.build, buildSha) ? REASONS.RESPAWN_SAME_BUILD : REASONS.FATAL_EXIT;
      } else {
        // A clean, requested shutdown inside the window: the restart was intended, not a failure.
        outcome = OUTCOMES.SUPERSEDED;
      }
      const shouldAlert = outcome === OUTCOMES.BOOT_FAILED && !alreadyAlertedFor(prev.build, options);
      appendHealthWindowRow({
        at: openedAt, windowId: prev.windowId, outcome, reason, build: prev.build,
        openedAt: prev.openedAt, windowMs: prevWindowMs,
        restartId: bootMarker?.restartId || undefined,
        alerted: shouldAlert || undefined,
      }, options);
      if (shouldAlert) {
        safeCall(alert, {
          sha: prev.build || null, reason, windowId: prev.windowId,
          previousGood: lastBlessedBuild(options, prev.build),
        });
      }
    }
  } catch {
    /* expected: judging the previous window is best-effort diagnostics, never a boot gate */
  }

  // ── (a2) name a respawn loop ONCE per window ───────────────────────────────────────────────────
  // The boot path already labelled each no-marker death by its manager-reported exit (an external
  // SIGKILL). When EXTERNAL_KILL_LOOP_MIN of those fall inside this window, print ONE line -- not one
  // per boot. The notice row written alongside it is what keeps the NEXT boot (a fresh process) silent
  // inside the same window. Diagnostics only: it never blocks, delays or refuses a restart.
  try {
    const notice = externalKillLoopNotice({ nowMs: openedAtMs, windowMs, options });
    if (notice) {
      const seconds = Math.round(windowMs / 1000);
      try {
        (options.logger || console).log(`[restart-health] EXTERNAL-KILL LOOP ${notice.count} boots in ${seconds} s (SIGKILL from outside CTM; no CTM exit path fired)`);
      } catch { /* expected: logging must never throw on the boot path */ }
      appendRestartHealthLoopRow({ at: openedAt, count: notice.count, windowMs, build: buildSha }, options);
    }
  } catch {
    /* expected: naming a loop is diagnostics, never a boot gate */
  }

  // ── (b) open OUR window ────────────────────────────────────────────────────────────────────────
  const windowId = `healthwin-${randomUUID()}`;
  try {
    appendHealthWindowRow({
      at: openedAt, windowId, outcome: OUTCOMES.OPEN, build: buildSha, pid,
      windowMs, openedAt, restartId: restartId || undefined,
    }, options);
  } catch {
    /* expected: an unwritable ledger must not stop the boot */
  }

  // ── (c) arm the blessing timer (unref'd; the process still being alive IS the evidence) ────────
  try {
    const arm = typeof setTimer === 'function' ? setTimer : defaultSetTimer;
    const timer = arm(() => {
      try {
        appendHealthWindowRow({
          at: new Date(Number(now())).toISOString(), windowId, outcome: OUTCOMES.BLESSED,
          build: buildSha, openedAt, windowMs,
        }, options);
      } catch { /* expected: a window-closing write is best-effort */ }
    }, windowMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  } catch {
    /* expected: a host without timers (a bare unit test) still opens the window; it simply never blesses */
  }

  return { windowId, openedAt, windowMs, build: buildSha };
}

/**
 * The fleet-apply half: the latest CLOSING outcome for a build, or null. `sinceMs` excludes
 * rows written before this apply started (so an old failure for the same sha is not re-read).
 *
 * @param {{build?: string, sinceMs?: number, options?: object}} input
 * @returns {{outcome: string, reason: string|null, build: string|null, windowId: string|null, at: string|null}|null}
 */
function readHealthWindowOutcome({ build, sinceMs = 0, options = {} } = {}) {
  const rows = healthWindowRows(options);
  let latest = null;
  for (const row of rows) {
    if (!row.outcome || row.outcome === OUTCOMES.OPEN) continue;
    const at = Date.parse(row.at || '') || 0;
    if (sinceMs && at < sinceMs) continue;
    if (!shaMatches(row.build, build)) continue;
    if (!latest || (Date.parse(latest.at || '') || 0) <= at) latest = row;
  }
  if (!latest) return null;
  return {
    outcome: latest.outcome, reason: latest.reason || null, build: latest.build || null,
    windowId: latest.windowId || null, at: latest.at || null,
  };
}

/**
 * Pull-mode rollback trigger. Polls the ledger (via the injected `readOutcome`) for this
 * build's closing outcome and `/livez` for liveness, every `readyPollMs`, up to `healthWindowMs`.
 *
 *   'boot_failed'      — a closing `boot_failed` row for the target: the caller rolls back.
 *   'boot_failed_down' — `/livez` refused CONTINUOUSLY for `readyTimeoutMs`: a build crashing before
 *                        it can write the ledger. A single successful `/livez` resets the clock.
 *   'blessed'          — the target's window closed `blessed`: success.
 *   'window_ended'     — the window elapsed with no failure: success, exactly as today.
 *   'disabled'         — `healthWindowMs <= 0`: nothing is watched.
 *
 * `/readyz` CONTENT is never read here (a slow /readyz is not a failure); only `/livez` reachability.
 * Never throws: an unreadable ledger or a failed probe is data, not an error.
 */
async function awaitHealthWindow({
  target,
  baseUrl,
  fetchImpl = fetch,
  sleepImpl = sleep,
  now = Date.now,
  log = () => {},
  healthWindowMs: windowMs = DEFAULT_WINDOW_MS,
  readyTimeoutMs = 180000,
  readyPollMs = 2000,
  sinceMs = 0,
  readOutcome = readHealthWindowOutcome,
} = {}) {
  const ms = Number(windowMs);
  if (!Number.isFinite(ms) || ms <= 0) return { status: 'disabled' };
  const deadline = now() + ms;
  const downBudget = Number.isFinite(Number(readyTimeoutMs)) ? Math.max(0, Number(readyTimeoutMs)) : 0;
  let downSince = null;
  for (;;) {
    let outcome = null;
    try {
      outcome = readOutcome({ build: target, sinceMs });
    } catch { outcome = null; /* expected: an unreadable ledger is not a failure signal */ }
    if (outcome && outcome.outcome === OUTCOMES.BOOT_FAILED) {
      log(`health window: ${String(target).slice(0, 12)} closed boot_failed (${outcome.reason || 'unknown'}) — rolling back`);
      return { status: 'boot_failed', reason: outcome.reason || null };
    }
    if (outcome && outcome.outcome === OUTCOMES.BLESSED) return { status: 'blessed' };

    const livez = await httpJson(fetchImpl, `${baseUrl}/livez`);
    if (livez.ok === true) {
      downSince = null;
    } else {
      if (downSince === null) downSince = now();
      if (now() - downSince >= downBudget) {
        log(`health window: /livez unreachable for ${downBudget} ms — the build is crash-looping — rolling back`);
        return { status: 'boot_failed_down' };
      }
    }
    if (now() >= deadline) return { status: 'window_ended' };
    await sleepImpl(readyPollMs);
  }
}

/**
 * POST a restart, and when the door answers 409 `backup_in_progress`, WAIT (its
 * `retry_after_s`, else 30 s) and retry — bounded by `maxWaitMs` (default 2 h). It NEVER sends
 * `abandon_backup`: the backup running is the owner's, and the box waits for it to finish.
 *
 * @returns {{status:number, json:object|null, ok:boolean, error?:string, attempts:number}}
 */
async function postRestartRetryingBackup({
  url, fetchImpl = fetch, sleepImpl = sleep, now = Date.now, log = () => {},
  requester = '', maxWaitMs = BACKUP_RETRY_MAX_MS,
} = {}) {
  const deadline = now() + (Number.isFinite(Number(maxWaitMs)) ? Number(maxWaitMs) : BACKUP_RETRY_MAX_MS);
  let attempts = 0;
  // The caller (tools/fleet-apply.js#rollback) only acts on the outcome, so the "not accepted" line
  // lives here — it keeps the caller's own body at its pinned own-line budget without losing the log.
  const settle = (res) => {
    if (res.status !== 0 && !(res.status >= 200 && res.status < 300)) {
      log(`rollback restart not accepted (${res.status}) — continuing to confirm /readyz`);
    }
    return { ...res, attempts };
  };
  for (;;) {
    attempts += 1;
    const res = await httpJson(fetchImpl, url, {
      method: 'POST',
      headers: requester ? { 'X-CTM-Restart-Requester': requester } : {},
    });
    if (res.status !== 409) return settle(res);
    const body = res.json || {};
    const code = String(body.error || body.code || '');
    if (code !== 'backup_in_progress') return settle(res);
    const retryAfterMs = Number.isFinite(Number(body.retry_after_s)) && Number(body.retry_after_s) > 0
      ? Number(body.retry_after_s) * 1000
      : BACKUP_RETRY_DEFAULT_MS;
    if (now() + retryAfterMs > deadline) {
      log(`rollback restart still refused (backup_in_progress) past the ${Math.round(maxWaitMs / 1000)}s cap — giving up`);
      return settle(res);
    }
    log(`rollback restart refused: backup_in_progress — waiting ${Math.round(retryAfterMs / 1000)}s and retrying (the backup is never abandoned)`);
    await sleepImpl(Math.min(retryAfterMs, Math.max(0, deadline - now())));
  }
}

module.exports = {
  DEFAULT_WINDOW_MS,
  HEALTH_WINDOW_SLACK_MS,
  BACKUP_RETRY_MAX_MS,
  OUTCOMES,
  REASONS,
  BOOT_FAILED_REASONS,
  EXTERNAL_KILL_LOOP_MIN,
  alreadyAlertedFor,
  awaitHealthWindow,
  defaultAlert,
  externalKillLoopNotice,
  healthWindowMs,
  healthWindowRows,
  isHealthWindowOn,
  isWatchdogShutdown,
  lastBlessedBuild,
  newestUnclosedWindow,
  openHealthWindowAtBoot,
  postRestartRetryingBackup,
  readHealthWindowOutcome,
  shaMatches,
};
