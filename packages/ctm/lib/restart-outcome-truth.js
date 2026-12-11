'use strict';

// (restart & resume design): the restart-outcome recording that used to be
// inlined in server.js. server.js is a frozen file (file-size ratchet), so each
// site there is a one-line call into this module.

// Boot reconcile decided NOT to adopt a host whose record we are removing.
// Returns the kill reason (`probe:<reason>` when the pid is alive, else `stale-record`).
function recordReconcileNonAdopt({ rollup, recordSessionDiagnostic, record, matching, probeReason, pidAlive }) {
  const killReason = pidAlive ? `probe:${probeReason}` : 'stale-record';
  rollup.recordHostKilled(record.hostId, killReason);
  for (const sessionId of matching) {
    recordSessionDiagnostic(sessionId, 'host-adopt-failed', { reason: killReason, hostId: record.hostId, hostKilled: killReason !== 'stale-record' });
  }
  return killReason;
}

// Crash cap tripped: every lingering previous-boot host with a live pid is shut down and its
// record removed BEFORE the revive tier runs. Leaving it would put two CLIs on one transcript,
// which is worse than the churn. Returns the records that were killed.
async function killHostsForCrashCap({ records, rollup, isAlive, shutdownHost, removeRecord, skip = () => false, errorSink }) {
  const killed = [];
  for (const record of records) {
    if (skip(record) || !isAlive(record.pid)) continue;
    let outcome = '';
    try { outcome = await shutdownHost(record); } catch (e) { errorSink.report('boot-reconcile:crash-cap-shutdown', e, { hostId: record.hostId }); }
    // A refusal ('foreign' / 'pid-reused') sent no signal, so it is never ledgered as killed.
    const refused = outcome === 'foreign' || outcome === 'pid-reused';
    if (!refused) rollup.recordHostKilled(record.hostId, 'crash-cap');
    try { await removeRecord(record); } catch (e) { errorSink.report('boot-reconcile:crash-cap-remove', e, { hostId: record.hostId }); }
    if (!refused) killed.push(record);
  }
  return killed;
}

function recordCrashCapRows({ recordSessionDiagnostic, startupTasks, deaths }) {
  for (const t of startupTasks) {
    recordSessionDiagnostic(t.session_id, 'host-adopt-failed', { reason: 'crash-cap', deaths: deaths.length });
  }
}

// Adopt failed and the task fell through to eager/defer. A 'defer' is a placeholder
// (no process runs) and is counted here; an 'eager' fallback is counted once, at the
// revive site (recordEagerRevive), so it only tags the reason.
function recordAdoptFallback({ recordOutcome, sessionId, classification, restoreTask }) {
  if (classification === 'defer') recordOutcome('deferred');
  else if (classification === 'eager' && restoreTask && typeof restoreTask === 'object') restoreTask._reviveReason = 'adopt-failed';
}

// Every eager revive (host already dead, or adopt failed) is counted exactly once, right
// after the revived session exists. Memda agent sessions are not hosted: not counted.
function recordEagerRevive({ recordOutcome, recordSessionDiagnostic, sessionId, restoreTask }) {
  if (restoreTask?.type === 'memda') return false;
  recordOutcome('revived');
  recordSessionDiagnostic(sessionId, 'host-revived', { reason: restoreTask?._reviveReason || 'no-live-host' });
  return true;
}

function recordLingerEntered({ sessions, isHosted, hostIdForSession, recordSessionDiagnostic, errorSink }) {
  for (const session of sessions) {
    if (!isHosted(session)) continue;
    let hostId = null;
    try { hostId = hostIdForSession(session.id); }
    catch (e) { errorSink.report('restart:linger-host-id', e, { sessionId: session.id }); }
    recordSessionDiagnostic(session.id, 'host-linger-entered', hostId ? { hostId } : {});
  }
}

// The model proxy's own restart outcome, as `adoption.proxy`. The default is the
// real supervisor, required LAZILY (this module loads during boot, before any proxy exists), and a
// failure is reported and answered as null — a diagnostics row must never break the boot it describes.
function _proxyOutcomeFor(proxyOutcome, errorSink) {
  try {
    const outcome = (proxyOutcome || (() => require('./oauth-proxy-supervisor').lastRestartOutcome()))();
    return outcome && typeof outcome === 'object' ? outcome : null;
  } catch (e) {
    if (errorSink && typeof errorSink.report === 'function') errorSink.report('restore:proxy-outcome', e);
    return null;
  }
}

// Ledgering must never break boot: any failure is reported, not thrown.
function appendRestoreCompleteLedger({ build, summary, errorSink, proxyOutcome, logger, ledger = require('./restart-ledger') }) {
  // `proxy` is nested FIRST on purpose: lib/restart-ledger.js:57-68 keeps an object's first 10 keys, and
  // the adoption summary already carries more than that, so a trailing key would be silently dropped from
  // the very row the metric is judged on.
  const adoption = () => ({ proxy: _proxyOutcomeFor(proxyOutcome, errorSink), ...summary() });
  try {
    const bootRestartId = ledger.getBootRestartId();
    const adoptionBlock = adoption();
    // The turn-level outcome join. `survivalForRestore` reads this restart's
    // `requested` row (the OLD process wrote it before exit, so it is only in the ledger file), joins it
    // with the adoption outcome just produced, logs the mismatch once, and returns the `survival` object.
    // It is null -- so the row carries no `survival` key -- for a restart with no requested row
    // (e.g. a launchd respawn with no restartId).
    const survival = typeof ledger.survivalForRestore === 'function'
      ? ledger.survivalForRestore(bootRestartId, adoptionBlock, { logger })
      : null;
    const detail = { newPid: process.pid, build, adoption: adoptionBlock };
    if (survival) detail.survival = survival;
    if (bootRestartId) {
      ledger.appendRestartReceiptStage(bootRestartId, 'restore_complete', detail);
    } else {
      ledger.appendRestartLedgerEntry({
        method: 'launchd-respawn', requester: { source: 'launchd' }, reason: 'restore complete (no restart id)',
        force: false, guardVerdict: { blocked: false, blockers: [] }, build, stage: 'restore_complete', adoption: adoptionBlock,
      });
    }
  } catch (e) { errorSink.report('restore:ledger', e); }
}

function createRestartOutcomesHandler({ sendJsonResponse, summary, readRecentRestoreOutcomes }) {
  return async function apiDiagnosticsRestartOutcomes(req, res, url) {
    const limit = Math.min(100, Math.max(1, Math.floor(Number(url.searchParams.get('limit'))) || 20));
    return sendJsonResponse(res, 200, { outcomes: await readRecentRestoreOutcomes({ limit }), current: summary() });
  };
}

module.exports = {
  recordReconcileNonAdopt,
  recordCrashCapRows,
  killHostsForCrashCap,
  recordAdoptFallback,
  recordEagerRevive,
  recordLingerEntered,
  appendRestoreCompleteLedger,
  createRestartOutcomesHandler,
};
