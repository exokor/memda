'use strict';

// Hub-side relay DELIVERY counters and the two send paths that feed them, hand-split VERBATIM out of
// lib/remote-machine-link.js when that file reached the 1500-line cap (tools/file-size-lint.js).
//
// Two process-lifetime ledgers answer "did a relayed frame actually reach the hub browser?":
//   * _undelivered      — downstream: a frame this viewer was NOT sent.
//   * _upstreamRefused  — upstream: a box auth-error refusing a relayed frame no pending origin could
//                         claim.
//
// A FACTORY taking this module's three private helpers (lib/remote-machine-link-helpers.js), so the
// relay never requires it back and lib/** stays acyclic — the same shape as lib/remote-machine-link-
// catalog.js / lib/remote-catalog-request.js. Every identifier keeps its name, so every call site in
// the relay is byte-identical to before the move.

function createRelayDeliveryCounters({ _string, _frameSessionId, _toHubHop }) {
  // At most one
  // `relay-frame-undelivered` diagnostic per (session, reason) window. The counter itself is
  // unthrottled; only the report is.
  const UNDELIVERED_REPORT_INTERVAL_MS = 10000;

  // ---------------------------------------------------------------------------------------------
  // The per-session relay UNDELIVERED counter.
  //
  // The local delivery contract
  // bypasses send admission, so a frame that reached nobody is counted locally. The relay did NOT:
  // every hub-browser copy goes through `ctx.send` = `_wsSend`, whose ADMISSION_RESULTS value was
  // discarded, so a throttled / stalled / coalesced viewer silently missed frames the box believed it
  // had delivered (and acked). This counts every non-'sent' downstream send and reports it, throttled
  // so one stalled viewer cannot flood the diagnostics table. The frame path then reports
  // only send-error / socket-not-open, which is the live proof.
  // ---------------------------------------------------------------------------------------------

  // `${sessionId}\u0000${reason}` -> { count, total, sinceMs, lastReportMs, type, clientId }
  // `count` is the accumulation since the last report; `total` is the lifetime count.
  const _undelivered = new Map();

  /** Plain snapshot of the undelivered counters, for tests and a hub diagnostics read. */
  function undeliveredCounters() {
    const rows = [];
    for (const [key, entry] of _undelivered) {
      const sep = key.indexOf('\u0000');
      rows.push({
        sessionId: key.slice(0, sep),
        reason: key.slice(sep + 1),
        count: entry.count,
        total: entry.total,
        type: entry.type,
      });
    }
    return rows;
  }

  /**
   * Record one downstream relayed send this viewer did not get as sent. Reason is an ADMISSION_RESULTS
   * value ('dropped-backpressure' | 'closed-backpressure' | 'dropped-diet' | 'coalesced') or our own
   * 'send-error' / 'socket-not-open'. At most one `relay-frame-undelivered` diagnostic per
   * (sessionId, reason) per UNDELIVERED_REPORT_INTERVAL_MS, carrying the count accumulated in the
   * window. A sink fault is swallowed: the COUNTER is the contract, and a diagnostics failure must
   * never break relayed frame delivery.
   */
  function _noteUndelivered(ctx, frame, reason, d) {
    const sessionId = _frameSessionId(frame);
    const key = `${sessionId}\u0000${reason}`;
    const now = d.now();
    let entry = _undelivered.get(key);
    if (!entry) {
      entry = {
        count: 0,
        total: 0,
        sinceMs: now,
        lastReportMs: null,
        type: frame && frame.type,
        clientId: String((ctx && ctx.ws && ctx.ws.clientId) || ''),
      };
      _undelivered.set(key, entry);
    }
    entry.count += 1;
    entry.total += 1;
    entry.type = frame && frame.type;
    if (entry.lastReportMs != null && now - entry.lastReportMs < UNDELIVERED_REPORT_INTERVAL_MS) return;
    try {
      if (typeof d.recordDiagnostic === 'function') {
        d.recordDiagnostic(sessionId, 'relay-frame-undelivered', {
          reason, type: entry.type, count: entry.count, sinceMs: entry.sinceMs, clientId: entry.clientId,
        });
      }
    } catch {
      // expected: a diagnostics-sink fault must never break relayed frame delivery
    }
    entry.count = 0;
    entry.lastReportMs = now;
    entry.sinceMs = now;
  }

  // ---------------------------------------------------------------------------------------------
  // The upstream twin of the counter above.
  //
  // A box refusing a RELAYED frame answers `auth-error {messageType, code}`. `_routeAuthError` can
  // only hand that verdict to the socket that asked, so a refusal with NO pending origin — exactly the
  // shape of a rate-limited `ack`/`frame-receipt`, which is never remembered as pending — was dropped
  // on the floor: the hub browser waited for a verdict that no one ever saw.
  // Count every such refusal and report it, throttled the same way and for the same reason.
  // ---------------------------------------------------------------------------------------------

  // `${machineInstanceId}\u0000${sessionId}\u0000${messageType}` -> { count, total, code, sinceMs,
  // lastReportMs }. `count` is the accumulation since the last report; `total` is the lifetime count.
  const _upstreamRefused = new Map();

  /** Plain snapshot of the upstream-refusal counters, for tests and a hub diagnostics read. */
  function upstreamRefusedCounters() {
    const rows = [];
    for (const [key, entry] of _upstreamRefused) {
      const [machineInstanceId, sessionId, messageType] = key.split('\u0000');
      rows.push({
        machineInstanceId, sessionId, messageType, code: entry.code, count: entry.count, total: entry.total,
      });
    }
    return rows;
  }

  /**
   * Record one box `auth-error` refusing a RELAYED frame that no pending origin could claim. At most
   * one `relay-upstream-refused` diagnostic per (machine, session, messageType) per
   * UNDELIVERED_REPORT_INTERVAL_MS, carrying the count accumulated in the window. A sink fault is
   * swallowed: the COUNTER is the contract, and a diagnostics failure must never break relayed frames.
   */
  function _noteUpstreamRefused(link, frame, messageType, d) {
    const machineInstanceId = _string(link && link.machineInstanceId, 200);
    const sessionId = _frameSessionId(frame);
    const key = `${machineInstanceId}\u0000${sessionId}\u0000${messageType}`;
    const now = d.now();
    let entry = _upstreamRefused.get(key);
    if (!entry) {
      entry = {
        count: 0,
        total: 0,
        code: _string(frame && frame.code, 40),
        sinceMs: now,
        lastReportMs: null,
      };
      _upstreamRefused.set(key, entry);
    }
    entry.count += 1;
    entry.total += 1;
    entry.code = _string(frame && frame.code, 40);
    if (entry.lastReportMs != null && now - entry.lastReportMs < UNDELIVERED_REPORT_INTERVAL_MS) return;
    try {
      if (typeof d.recordDiagnostic === 'function') {
        d.recordDiagnostic(sessionId, 'relay-upstream-refused', {
          messageType, code: entry.code, count: entry.count, machineInstanceId,
        });
      }
    } catch {
      // expected: a diagnostics-sink fault must never break relayed frame delivery
    }
    entry.count = 0;
    entry.lastReportMs = now;
    entry.sinceMs = now;
  }


  /** Deliver an already-serialized frame to one hub browser socket (fan-out or reply routing). */
  function _sendToCtx(ctx, payload, frame, d) {
    try {
      if (!ctx || typeof ctx.send !== 'function') return;
      if (!ctx.ws || ctx.ws.readyState !== 1) {
        // The hub viewer's socket is gone — this frame reached nobody. Count it instead of
        // dropping it silently; the box owns the session and the viewer re-subscribes on reconnect.
        _noteUndelivered(ctx, frame, 'socket-not-open', d);
        return;
      }
      const result = ctx.send(payload);
      // `ctx.send` is `_wsSend(ws, payload)` in production, which returns an
      // ADMISSION_RESULTS value. Anything but 'sent' means THIS viewer did not get the frame as sent.
      // `undefined` (a test ctx whose send returns nothing) is not a verdict and records nothing.
      if (typeof result === 'string' && result !== 'sent') _noteUndelivered(ctx, frame, result, d);
    } catch {
      // expected: the hub browser socket died while a relayed frame was in flight — the box owns the
      // session and the UI re-subscribes on the next connect.
      _noteUndelivered(ctx, frame, 'send-error', d);
    }
  }

  function _sendFrame(ctx, frame, d) {
    _sendToCtx(ctx, JSON.stringify(_toHubHop(frame, ctx)), frame, d);
  }

  // Test seam: the two ledgers are process-lifetime state — a test that drove drops must not leak
  // its rows into the next one.
  function resetRelayDeliveryCounters() {
    _undelivered.clear();
    _upstreamRefused.clear();
  }

  return {
    UNDELIVERED_REPORT_INTERVAL_MS,
    undeliveredCounters,
    upstreamRefusedCounters,
    _noteUndelivered,
    _noteUpstreamRefused,
    _sendToCtx,
    _sendFrame,
    // Test seam: both ledgers are process-lifetime module state (the relay's _resetForTests calls it).
    resetRelayDeliveryCounters,
  };
}

module.exports = { createRelayDeliveryCounters };
