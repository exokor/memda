'use strict';

const DEFAULT_RESTORE_ACTIVITY_SUPPRESSION_MS = 10_000;

function numericMs(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function restoreHoldMs(runningHoldMs = 0) {
  return Math.max(DEFAULT_RESTORE_ACTIVITY_SUPPRESSION_MS, numericMs(runningHoldMs));
}

function beginRestoreState(session, opts = {}) {
  if (!session) return null;
  const now = numericMs(opts.now) || Date.now();
  const until = now + restoreHoldMs(opts.runningHoldMs);
  session._restoredFromStartup = true;
  session._restoreStarting = true;
  session._restoreStartingUntil = until;
  session._restoreActivitySuppressUntil = until;
  session._restoreStartedAt = now;
  session._restoreProviderReadyAt = 0;
  session._restoreProviderReadySource = '';
  return { until };
}

function restoreStartingActive(session, now = Date.now()) {
  if (!session || !session._restoreStarting) return false;
  const until = numericMs(session._restoreStartingUntil);
  return !until || now < until;
}

// When the `restore` park protection (lib/session-lifecycle.js) stops applying to this session, as
// epoch ms, or null when it does not apply now. Never in the past. Letting a park refusal carry this
// time is what lets a queued lead-model switch wake exactly when the boot restore storm ends
//
function restoreProtectionUntil(session, { restoreInProgress, restoreCompletedAt, graceMs, now = Date.now() }) {
  const ends = [];
  if (restoreStartingActive(session, now)) {
    const until = numericMs(session._restoreStartingUntil);
    // `until` 0 is open-ended: it ends when the restore finishes, which is a status edge
    // (resuming -> idle) the switch already listens to, so there is no clock to hand out.
    if (until > now) ends.push(until);
  }
  if (restoreInProgress) ends.push(now + Math.max(0, graceMs)); // lower bound
  else if (restoreCompletedAt > 0 && now - restoreCompletedAt < graceMs) ends.push(restoreCompletedAt + graceMs);
  return ends.length ? Math.max(...ends) : null;
}

function restoreActivitySuppressed(session, now = Date.now()) {
  if (!session) return false;
  const until = numericMs(session._restoreActivitySuppressUntil);
  if (!until || now >= until) return false;
  const startedAt = numericMs(session._restoreStartedAt);
  const lastUserInputAt = numericMs(session.lastUserInputAt);
  return !(lastUserInputAt && (!startedAt || lastUserInputAt >= startedAt));
}

function clearRestoreState(session) {
  if (!session) return session;
  session._restoredFromStartup = false;
  session._restoreStarting = false;
  session._restoreStartingUntil = 0;
  session._restoreActivitySuppressUntil = 0;
  session._restoreStartedAt = 0;
  return session;
}

function markProviderReady(session, now = Date.now(), source = 'provider-ready-frame') {
  if (!session || (!session._restoredFromStartup && !session._restoreStarting)) return false;
  const readyAt = numericMs(now) || Date.now();
  clearRestoreState(session);
  session._restoreProviderReadyAt = readyAt;
  session._restoreProviderReadySource = String(source || 'provider-ready-frame');
  return true;
}

function markUserInput(session, now = Date.now()) {
  if (!session) return session;
  session.lastUserInputAt = now;
  if (session._restoredFromStartup || session._restoreStarting
    || restoreStartingActive(session, now) || restoreActivitySuppressed(session, now)) {
    clearRestoreState(session);
  }
  return session;
}

module.exports = {
  DEFAULT_RESTORE_ACTIVITY_SUPPRESSION_MS,
  beginRestoreState,
  clearRestoreState,
  markProviderReady,
  markUserInput,
  restoreActivitySuppressed,
  restoreHoldMs,
  restoreProtectionUntil,
  restoreStartingActive,
};
