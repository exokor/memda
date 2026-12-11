'use strict';

// screen-probe-requests.js
//
// The pending-request registry that joins the two halves of POST /api/debug/screen-probe:
//   * the route (lib/api/misc-ops.js) opens a request, sends { type: 'screen-probe-request' } to
//     every local socket that views the session, and awaits the replies (<= PROBE_DEADLINE_MS);
//   * lib/client-diag-handler.js resolves the request as each page's `screen-probe` row arrives.
//
// One module-level singleton is what lets the two halves meet WITHOUT a wiring change to the server
// init that builds the client-diag handler (those init files are not editable here).
// A caller may still inject its own instance via the `screenProbeRequests` dep.
//
// Nothing here sleeps or polls: `begin` arms ONE bounded timer that only settles the promise the
// route already awaited, and `resolveReply` clears it as soon as every expected socket answered.

const PROBE_MIN_INTERVAL_MS = 2000; // a second probe for the session inside this window is a 429
const PROBE_DEADLINE_MS = 3000;     // the route waits at most this long for replies
const MAX_SESSIONS = 512;           // bounded: a long-lived hub must not pin one row per session probed

function createScreenProbeRequests(opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const armTimer = typeof opts.setTimeout === 'function' ? opts.setTimeout : setTimeout;
  const disarmTimer = typeof opts.clearTimeout === 'function' ? opts.clearTimeout : clearTimeout;

  // sessionId -> ms of the last accepted probe (the rate window).
  const lastProbeAtBySession = new Map();
  // requestId -> { sessionId, expected, replies, resolve, timer }.
  const pendingByRequestId = new Map();
  let seq = 0;

  // True when a probe for this session was accepted < PROBE_MIN_INTERVAL_MS ago. The route
  // answers 429 without stamping, so a rejected probe never extends its own window.
  function tooSoon(sessionId) {
    const last = Number(lastProbeAtBySession.get(String(sessionId))) || 0;
    return last > 0 && now() - last < PROBE_MIN_INTERVAL_MS;
  }

  // Opens a probe: stamps the session's rate window and returns { requestId, done }. `done` settles
  // with the collected replies as soon as `expected` sockets have answered, or at PROBE_DEADLINE_MS
  // with however many arrived (never rejects — a silent page is reported as a missing reply).
  function begin(sessionId, expected) {
    const sid = String(sessionId);
    seq += 1;
    const requestId = `sp-${seq.toString(36)}-${Math.floor(now()).toString(36)}`;
    lastProbeAtBySession.delete(sid);
    lastProbeAtBySession.set(sid, now());
    while (lastProbeAtBySession.size > MAX_SESSIONS) {
      lastProbeAtBySession.delete(lastProbeAtBySession.keys().next().value);
    }
    const count = Math.max(1, Number(expected) || 1);
    const done = new Promise((resolve) => {
      const entry = { sessionId: sid, expected: count, replies: [], timer: null, settled: false };
      entry.finish = () => {
        if (entry.settled) return;
        entry.settled = true;
        pendingByRequestId.delete(requestId);
        if (entry.timer !== null) {
          try { disarmTimer(entry.timer); } catch { /* expected: a cleared timer id cannot fail a probe */ }
          entry.timer = null;
        }
        resolve(entry.replies);
      };
      pendingByRequestId.set(requestId, entry);
      try {
        entry.timer = armTimer(entry.finish, PROBE_DEADLINE_MS);
      } catch {
        /* expected: an unrunnable scheduler leaves the request to resolve on the next reply */
        entry.timer = null;
      }
    });
    return { requestId, done };
  }

  // One page reply. `details` is the caller's already-sanitized row (flat scalars only).
  // Returns true when the reply belonged to a live request, false otherwise (so the client-diag
  // handler can still record a late/unknown `screen-probe` row without a matching request).
  function resolveReply(ws, msg, details) {
    const requestId = msg && msg.details && typeof msg.details.requestId === 'string'
      ? msg.details.requestId : '';
    if (!requestId) return false;
    const entry = pendingByRequestId.get(requestId);
    if (!entry || entry.settled) return false;
    if (entry.sessionId !== String(msg.id)) return false;
    entry.replies.push({
      clientId: (ws && typeof ws.clientId === 'string' && ws.clientId) ? ws.clientId : null,
      socketGeneration: Number((ws && ws.socketGeneration) || 0),
      details: details && typeof details === 'object' ? details : {},
    });
    if (entry.replies.length >= entry.expected) entry.finish();
    return true;
  }

  // Test-only teardown: drop every pending request and rate window so one test cannot leak into the
  // next. Production callers never call it.
  function _reset() {
    for (const entry of pendingByRequestId.values()) {
      entry.settled = true;
      if (entry.timer !== null) {
        try { disarmTimer(entry.timer); } catch { /* expected: a cleared timer id cannot fail teardown */ }
        entry.timer = null;
      }
    }
    pendingByRequestId.clear();
    lastProbeAtBySession.clear();
  }

  return {
    tooSoon,
    begin,
    resolveReply,
    _reset,
    pendingCount: () => pendingByRequestId.size,
    _constants: { PROBE_MIN_INTERVAL_MS, PROBE_DEADLINE_MS, MAX_SESSIONS },
  };
}

// The process-wide instance the route and the client-diag handler both reach for.
const singleton = createScreenProbeRequests();

module.exports = {
  createScreenProbeRequests,
  singleton,
  PROBE_MIN_INTERVAL_MS,
  PROBE_DEADLINE_MS,
};
