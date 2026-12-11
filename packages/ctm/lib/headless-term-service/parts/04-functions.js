const S = require('../state');
const functions1 = require('./01-functions');
const functions2 = require('./02-functions');
const functions3 = require('./03-functions');




function dispatchHeadlessMessage(msg) {
  const sessionId = msg && msg.sessionId;
  if (sessionId && msg.type === 'getViewportText') {
    // SAB stamp only. This op is outside the per-session chain and cannot wedge it,
    // and the in-flight table holds ONE row per session -- registering here would overwrite
    // (and its end() would then delete) a wedged chain op for the same session, hiding the
    // very wedge exists to name.
    const packed = functions1._stampOp(sessionId, msg.type);
    return functions3.handleMessage(msg).finally(() => functions1._clearOp(packed));
  }
  if (!sessionId) {
    return functions3.handleMessage(msg).catch((err) => {
      functions1.postTransport({
        type: 'worker-error',
        sessionId: '',
        message: err && err.message ? err.message : String(err),
      });
    });
  }
  return functions2.enqueueSessionOp(sessionId, () => functions3.handleMessage(msg), msg.type);
}
function bindHeadlessTerminalService(options = {}) {
  if (typeof options.postMessage !== 'function') {
    throw new Error('bindHeadlessTerminalService requires postMessage');
  }
  S.postMessage = options.postMessage;
  S._stateSyncClock = { now: typeof options.now === 'function' ? options.now : () => Date.now(), setTimer: typeof options.setTimer === 'function' ? options.setTimer : setTimeout, clearTimer: typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout };
  if (typeof options.onMessage === 'function') options.onMessage(dispatchHeadlessMessage);
  return {
    handleMessage: dispatchHeadlessMessage,
    hasTerminal,
    // report-only views of the per-session in-flight op table.
    getInFlightOps: () => S._inFlightOps.list(),
    oldestInFlightOps: (n) => S._inFlightOps.oldest(n),
    getStats() {
      const pendingStats = S.pendingStateSyncClients.snapshot();
      const warningStats = S._stalledSessionWarnings.snapshot();
      return {
        terminals: S.terminals.size,
        writeQueues: S.writeQueues.size,
        opQueues: S.opQueues.size,
        stateSyncSessions: typeof S._stateSyncEmitter.sessionCount === 'function'
          ? S._stateSyncEmitter.sessionCount()
          : 0,
        stateSyncFlushTimers: S._stateSyncFlushTimers.size,
        stateSyncFloodSessions: S._stateSyncFlood.size,
        viewedSessions: S._stateSyncViewers.size,
        pendingStateSyncSessions: pendingStats.sessions,
        pendingStateSyncClients: pendingStats.clients,
        pendingStateSyncOldestAgeMs: pendingStats.oldestAgeMs,
        pendingStateSyncCounters: pendingStats.counters,
        stalledWarningIdentities: warningStats.identities,
        stalledWarningSessions: warningStats.identities,
        stalledWarningCounters: warningStats.counters,
        approvalGateSessions: S._gateMissLog.size,
        writeStallSessions: S._writeStallCounts.size,
        errors: S.errorSink.snapshot(),
      };
    },
    // Async now (was sync) so it can give destroy's own
    // pending-archive-flush behavior to every entry still resident when this runs --
    // reachable when a caller (e.g. workers/session-host-process.js's
    // schedulePostExitShutdown / spawn-failed paths) closes without ever routing each
    // session through the per-session 'destroy' op first. Callers that can await this
    // (session-host-pool-process.js's shutdownAll/performEmptyExit) now do; callers that
    // fire-and-forget still work exactly as before (unhandled promise, best-effort).
    // Deliberately NO flush-tail here -- same seam-safety reasoning as the 'destroy' op
    // above: the server pairs flush-tail with the snapshot that follows it; a blind
    // flush at close time would outgrow the last persisted snapshot's recorded seam.
    async close() {
      const hadCapture = [];
      const paintedClosing = [];
      for (const [sessionId, entry] of S.terminals.entries()) {
        if (entry.painted) paintedClosing.push(entry.painted.close());               // Each live stretch is sealed and its log flushed before the process goes
        else if (entry.paintedLog) paintedClosing.push(entry.paintedLog.close());
        if (entry.captureHandle && !entry.captureDisabled) hadCapture.push(sessionId);
        try { entry.term.dispose(); } catch {}
        try {
          entry.liveEvidenceTerm?.dispose();
        } catch (error) {
          S.errorSink.report('live-evidence:close-dispose', error, { sessionId });
        }
        S.terminals.delete(sessionId);
      }
      for (const timer of S._stateSyncFlushTimers.values()) clearTimeout(timer);
      for (const timer of S._stateSyncNudgeTimers.values()) clearTimeout(timer);
      S._stateSyncFlushTimers.clear();
      S._stateSyncFlood.clear();
      S._stateSyncPendingClearScrollback.clear();
      S._stateSyncNudgeSuppressed.clear();
      S._stateSyncNudgeTimers.clear();
      S._stateSyncViewers.clear();
      S.pendingStateSyncClients.clear();
      S._recentlyDestroyedSessions.clear();
      S._stalledSessionWarnings.clear();
      S._gateMissLog.clear();
      S._writeStallCounts.clear();
      S._cursorNormalizationDiagnosticAt.clear();
      if (typeof S._stateSyncEmitter.clear === 'function') S._stateSyncEmitter.clear();
      S.writeQueues.clear();
      S.opQueues.clear();
      // Mirrors destroy's own pending-archive-flush: rows the capture
      // appended recently may still sit in the archive store's in-memory `pending`
      // queue -- persisting them to disk needs an explicit flush() before this process
      // exits, or the store's own background timer (default 250ms) never gets the
      // chance to run. Best-effort per session; a failure here must never block
      // process exit.
      for (const closing of paintedClosing) {
        try { await closing; } catch (error) { S.errorSink.report('painted-rows:close', error); }
      }
      for (const sessionId of hadCapture) {
        try { await functions1._getScrollbackArchive().flush(sessionId); } catch { /* expected: flush() failing here must not block process exit -- this session's rows are still buffered in memory, at worst lost same as before */ }
      }
    },
  };
}

function hasTerminal(sessionId) { return S.terminals.has(String(sessionId || '')); }
exports.dispatchHeadlessMessage = dispatchHeadlessMessage;
exports.bindHeadlessTerminalService = bindHeadlessTerminalService;
exports.hasTerminal = hasTerminal;
