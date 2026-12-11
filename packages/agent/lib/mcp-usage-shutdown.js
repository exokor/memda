'use strict';

// The one owner of "stop taking work, then stop counting it".
//
// Shutdown ordering this module enforces (nothing else in the daemon should):
//   begin()  — SYNCHRONOUS and repeatable. Pauses the periodic usage timer
//              (stopUsage.beginShutdown) and closes HTTP admission once, capturing
//              the SINGLE drain promise. It starts no write and awaits nothing, so
//              a caller can end the periodic writes at the very start of shutdown
//              while the final flush still happens later, exactly once.
//   flush()  — awaits that drain, THEN runs the one final usage stop, and keeps the
//              result it actually returned.
//   report() — the fixed diagnostic, from the real stage results plus that kept
//              result. An unconfirmed drain (or a timed-out / failed / missing
//              telemetry_flush stage, or a missing usage result) reports the tail as
//              unknown — it is never inferred as success, and never as a fake 0.
//
// It never initializes, services, kills, restarts or re-times anything: the only
// server call is one close(), and the only timer it touches is the one the caller
// handed it through stopUsage.beginShutdown().

const { startMcpUsageFlusher } = require('./mcp-usage');

// Fixed reason codes — the diagnostic never carries an exception message.
const DRAIN_REASONS = Object.freeze({
  OK: null,
  NO_SERVER: 'no-http-server',
  CLOSE_ERROR: 'close_error',
});

function createMcpUsageShutdown({ httpServer, stopUsage, logger = console } = {}) {
  const log = (msg) => {
    try { logger.error(msg); } catch { /* expected: a failing logger must not change what shutdown reports or whether it proceeds */ }
  };
  let drainPromise = null;
  let drainState = null;
  let flushPromise = null;
  let usageResult = null;

  // The ONE close/drain promise for this process's lifetime. Repeat calls reuse it;
  // a second httpServer.close() would be rejected by Node (ERR_SERVER_NOT_RUNNING).
  const closeAdmission = () => {
    if (drainPromise) return drainPromise;
    if (!httpServer) {
      // Nothing was ever accepting connections: absent is "no admission to close",
      // never a failure, and never a fabricated close.
      drainState = { closed: true, reason: DRAIN_REASONS.NO_SERVER };
      drainPromise = Promise.resolve(drainState);
      return drainPromise;
    }
    drainPromise = new Promise((resolve) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        // The close() callback's error is CONSUMED, never dropped: an already-closed
        // server or a failed close is UNCONFIRMED, and must never read as a clean
        // drain.
        drainState = err ? { closed: false, reason: DRAIN_REASONS.CLOSE_ERROR } : { closed: true, reason: DRAIN_REASONS.OK };
        resolve(drainState);
      };
      try {
        httpServer.close(done);
        // Idle keep-alive sockets hold close() open forever; ending them is what
        // lets the drain settle. No deadline is changed here.
        httpServer.closeIdleConnections?.();
      } catch (err) {
        done(err || new Error('http close threw'));
      }
    });
    return drainPromise;
  };

  const drainConfirmed = () => Boolean(drainState && drainState.closed === true && drainState.reason !== DRAIN_REASONS.CLOSE_ERROR);

  // One fixed-shape unconfirmed verdict: the KNOWN *pending* counts are carried through
  // when the usage result exists, so the caller can see how much tail is unaccounted
  // for. `flushed_rows: 0` is deliberate and is not a measured zero — an unconfirmed
  // flush claims nothing was written, and `lost_tail_unknown: true` says the rest is
  // unknown rather than known-empty.
  const unconfirmed = (reason, pendingRows = 0, pendingCalls = 0) => ({
    state: 'pending',
    flushed_rows: 0,
    pending_rows: pendingRows,
    pending_calls: pendingCalls,
    lost_tail_unknown: true,
    reason,
  });

  return {
    /** SYNCHRONOUS, repeatable: pause periodic writes, close admission once. */
    begin() {
      try { stopUsage?.beginShutdown?.(); }
      catch { log('[memda] MCP usage interval pause failed — the final stop still runs'); }
      return closeAdmission();
    },
    /** The one close/drain promise (same object on every call). */
    drain() {
      return closeAdmission();
    },
    /** Await the drain, then the ONE final usage stop; keep its real result. */
    flush() {
      if (flushPromise) return flushPromise;
      flushPromise = (async () => {
        const drained = await closeAdmission();
        if (!drainConfirmed()) {
          log(`[memda] HTTP drain not confirmed before MCP usage stop (reason=${drained.reason}) — in-flight requests may still be arriving`);
        }
        try { usageResult = await stopUsage(); }
        catch {
          log('[memda] MCP usage stop produced no result — reporting the tail as unknown');
          usageResult = null;
        }
        return usageResult;
      })();
      return flushPromise;
    },
    /** Fixed diagnostic over the REAL stage results; never invents success. */
    report(stageResults) {
      const stage = Array.isArray(stageResults) ? stageResults.find((row) => row && row.name === 'telemetry_flush') : null;
      let reason = null;
      if (!stage) reason = 'stage_missing';
      else if (stage.timedOut === true) reason = 'stage_timed_out';
      else if (stage.error) reason = 'stage_failed';
      else if (!drainConfirmed()) reason = 'drain_unconfirmed';
      else if (!usageResult) reason = 'no_usage_result';
      if (reason) {
        const result = unconfirmed(reason, usageResult?.pending_rows || 0, usageResult?.pending_calls || 0);
        log(`[memda] MCP usage shutdown unconfirmed reason=${reason} pending_rows=${result.pending_rows} pending_calls=${result.pending_calls} lost_tail_unknown=true`);
        return result;
      }
      if (usageResult.state !== 'flushed') {
        log(`[memda] MCP usage shutdown state=${usageResult.state} reason=${usageResult.reason} flushed_rows=${usageResult.flushed_rows} pending_rows=${usageResult.pending_rows} pending_calls=${usageResult.pending_calls} lost_tail_unknown=${usageResult.lost_tail_unknown}`);
      }
      return usageResult;
    },
  };
}

// The cohesive STARTUP half of the same lifecycle: a caller hands over the HTTP
// server and the owner-worker write bridge, and gets back the object it drives
// through shutdown. Starting the periodic flusher and pointing it at brain's one
// writer is "stop counting this process's MCP usage" setup, so it belongs here
// with the module that owns stopping it — never re-inlined at the call site.
function startMcpUsageShutdown(httpServer, brainWrite) {
  const stopUsage = startMcpUsageFlusher({
    // The member ledger is the THIRD array of the same owner write — one transaction for all
    // four aggregates, and `brainWrite` is variadic, so no owner-side change is needed here.
    // The per-note exposure ledger is the FOURTH array. It MUST be forwarded here: this
    // process's 60 s flusher is the only writer lib/mcp-usage.js ever calls, so a flusher that
    // dropped the fourth argument would silently discard every exposure count (the store's own
    // default `[]` keeps that a no-op rather than an error, which is exactly why the omission
    // would be invisible).
    writer: (rows, outcomeRows, memberRows, exposureRows) => brainWrite('upsertMcpToolUsage', rows, outcomeRows, memberRows, exposureRows),
  });
  return createMcpUsageShutdown({ httpServer, stopUsage, logger: console });
}

module.exports = { createMcpUsageShutdown, startMcpUsageShutdown, DRAIN_REASONS };
