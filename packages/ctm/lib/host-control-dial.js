'use strict';

// The session-host control-socket dial, extracted from lib/session-host-manager.js
// Behaviour is unchanged; tests/host-dial-stall-clock.test.js pins it from this file.

const fs = require('node:fs');
const net = require('node:net');
const { connectEndpoint } = require('@memda/shared/platform/local-endpoint.js');
const { CONTROL_CONNECTION_ROLE, encodeFrame, createFrameDecoder, PROTOCOL_VERSION, FLOOR_VERSION } = require('./host-control-protocol');
const { hostRuntimeCompatibilityDecision } = require('./host-runtime-compatibility');
const { hashClosureFiles } = require('./host-closure-hash');
const { resolveDialRetryDeadline, DIAL_MAX_STALL_EXTENSION_RATIO } = require('./host-dial-stall-clock');

// Dial a host control endpoint within a stall-aware deadline. The first state frame
// is judged by hostRuntimeCompatibilityDecision (a differing closure hash is adoptable); later frames
// route to onFrame, while onState exposes adoptable session metadata.
//
// `target` is an endpoint object ({ kind, address }) or, unchanged, the bare path every
// caller passed before this change (which is also what a record written before it carries). On 'unix'
// the dial is byte-identical to before; on 'pipe' there is no socket file to stat, and the mutual
// handshake runs inside the platform seam before the hello, so a name that is gone (ENDPOINT_GONE)
// just schedules the next retry.
function dialControlSocketWithRetry(target, {
  serverBootId, onFrame, onState, timeoutMs = 5000, retryDelayMs = 200,
  protocolVersion = PROTOCOL_VERSION, connectEndpointFn,
} = {}) {
  const endpoint = typeof target === 'string' ? { kind: 'unix', address: target } : target;
  return new Promise((resolve, reject) => {
    const budgetMs = Math.max(0, Number(timeoutMs) || 5000);
    // Stall-aware, not fixed wall clock: see lib/host-dial-stall-clock.js for the incident where
    // this deadline drained during the server's OWN boot freeze and a healthy pooled host was
    // SIGTERM'd (taking its live sessions with it). `deadline` is reassigned as stall is credited
    // back; `_stallExtendedMs` is the running total and is capped, so a permanently stalled
    // server still times out rather than waiting forever.
    let deadline = Date.now() + budgetMs;
    let _stallExtendedMs = 0;
    const maxStallExtensionMs = budgetMs * DIAL_MAX_STALL_EXTENSION_RATIO;
    let settled = false;
    let helloAcked = false;
    let retryTimer = null, deadlineTimer = null, activeConn = null;
    function finishOk(conn) {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      resolve(conn);
    }
    function finishFail(err) {
      if (settled) return;
      settled = true;
      clearTimeout(retryTimer); clearTimeout(deadlineTimer);
      try { activeConn?.destroy(); } catch { /* expected: connection may already be gone */ }
      reject(err || new Error('control socket dial failed'));
    }
    function armDeadlineWatchdog(scheduledAt = Date.now()) {
      const delayMs = Math.max(1, deadline - scheduledAt);
      deadlineTimer = setTimeout(() => {
        const firedAt = Date.now();
        const credited = resolveDialRetryDeadline({ deadline, scheduledAt, firedAt, retryDelayMs: delayMs,
          extendedMs: _stallExtendedMs, maxExtensionMs: maxStallExtensionMs });
        deadline = credited.deadline; _stallExtendedMs = credited.extendedMs;
        if (firedAt < deadline) armDeadlineWatchdog(firedAt); else finishFail(new Error(`control socket handshake timed out after ${timeoutMs}ms`));
      }, delayMs);
      deadlineTimer.unref?.();
    }
    function scheduleRetry() {
      if (settled) return;
      if (Date.now() >= deadline) {
        finishFail(new Error(
          `control socket dial timed out after ${timeoutMs}ms`
          + (_stallExtendedMs > 0 ? ` (+${_stallExtendedMs}ms credited for main-loop stall)` : ''),
        ));
        return;
      }
      const scheduledAt = Date.now();
      retryTimer = setTimeout(() => {
        // A retry that fires far later than it was armed for means OUR event loop was starved --
        // that time is not evidence about the child, so give it back before re-testing the
        // deadline above. Bounded by maxStallExtensionMs.
        const credited = resolveDialRetryDeadline({
          deadline,
          scheduledAt,
          firedAt: Date.now(),
          retryDelayMs,
          extendedMs: _stallExtendedMs,
          maxExtensionMs: maxStallExtensionMs,
        });
        deadline = credited.deadline;
        _stallExtendedMs = credited.extendedMs;
        attempt();
      }, retryDelayMs);
      retryTimer.unref?.();
    }
    function attempt() {
      if (settled) return;
      // Do NOT dial before the host has created its socket. A connect to a missing unix socket
      // makes node build an ExceptionWithHostPort and capture its stack, and this loop runs every
      // retryDelayMs across every concurrent dial (pool + per-session + registry probes). A CPU
      // profile taken with the server's own auto-CPU-profiler, during a boot where a pooled host
      // was being started, showed the top self-time frames all inside
      // ExceptionWithHostPort / defaultPrepareStackTrace (with checkError and
      //                       scheduleRetry in `session-host-manager.js` below them):
      // i.e. the bulk of main-loop CPU went into building the retry loop's OWN connection errors. That
      // block (logged as a long event-loop stall) is what then starved the very handshake it
      // was polling for, until the dial "timed out" and the manager SIGTERM'd a healthy pooled
      // host, killing its live sessions. A self-inflicted starvation loop.
      //
      // fs.access (async -- never sync I/O on the main loop) is a cheap stat that produces no
      // exception object. This is a fast-path skip only: once the socket exists the dial below is
      // byte-identical to before, and a socket that appears between this check and the connect
      // still takes the ordinary error path.
      if (endpoint.kind !== 'unix') {
        // A pipe name is not a file -- there is nothing to stat, and a name that is not there
        // yet is the ordinary "host has not listened yet" retry.
        _connect();
        return;
      }
      fs.access(endpoint.address, fs.constants.F_OK, (missing) => {
        if (settled) return;
        if (missing) { scheduleRetry(); return; }
        _connect();
      });
    }
    function _connect() {
      if (settled) return;
      if (endpoint.kind !== 'unix') {
        // The seam's connectEndpoint owns connect + the mutual handshake; by the time it resolves the
        // 'connect' event has already fired, so the hello is written directly.
        const dial = connectEndpointFn || connectEndpoint;
        Promise.resolve()
          .then(() => dial(endpoint, { deadlineMs: Math.max(1, deadline - Date.now()) }))
          .then((conn) => {
            if (settled) { try { conn.destroy(); } catch { /* expected: already gone */ } return; }
            activeConn = conn;
            attach(conn, true);
          }, () => scheduleRetry());
        return;
      }
      let conn;
      try {
        conn = net.createConnection(endpoint.address);
        activeConn = conn;
      } catch {
        scheduleRetry();
        return;
      }
      attach(conn, false);
    }
    function attach(conn, connected) {
      const decoder = createFrameDecoder({
        onFrame: (msg) => {
          if (!helloAcked) {
            if (msg && msg.type === 'state') {
              const diskClosureHash = hashClosureFiles(Array.isArray(msg.closureFiles) ? msg.closureFiles : []), hostClosureHash = String(msg.closureHash || '');
              const compatibility = { ...hostRuntimeCompatibilityDecision({
                expectedProtocol: protocolVersion, actualProtocol: msg.protocolVersion,
                expectedFloor: FLOOR_VERSION, actualFloor: msg.floorVersion, diskClosureHash, hostClosureHash,
              }), hostClosureHash, diskClosureHash };
              if (!compatibility.compatible) {
                helloAcked = true;
                try { conn.destroy(); } catch { /* expected: already gone */ }
                finishFail(Object.assign(
                  new Error(`control socket host compatibility mismatch (${compatibility.reason})`),
                  { code: 'HOST_INCOMPATIBLE', compatibilityReason: compatibility.reason },
                ));
                return;
              }
              helloAcked = true;
              try { onState?.(msg, compatibility); } catch { /* expected: caller's onState must not wedge the dial */ }
              finishOk(conn);
            }
            return;
          }
          if (typeof onFrame === 'function') onFrame(msg);
        },
        onError: () => { try { conn.destroy(); } catch { /* expected: already gone */ } },
      });
      conn.on('data', (chunk) => decoder.push(chunk));
      const hello = () => {
        try {
          conn.write(encodeFrame({ type: 'hello', serverBootId, connectionRole: CONTROL_CONNECTION_ROLE.CONTROLLER, lastSeq: 0, protocolVersion, floorVersion: FLOOR_VERSION }));
        } catch {
          try { conn.destroy(); } catch { /* expected: already gone */ }
        }
      };
      if (connected) hello(); else conn.on('connect', hello);
      conn.on('error', () => { /* expected: close follows error and owns the sole retry */ });
      conn.on('close', () => { if (!helloAcked) scheduleRetry(); });
    }

    attempt();
    armDeadlineWatchdog();
  });
}

module.exports = { dialControlSocketWithRetry };
