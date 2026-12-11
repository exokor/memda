'use strict';

// The server has six close
// sites that can each fire the flap loop's teardown rung, and none of them named WHO closed the
// socket or WHY in a way a later investigator (or a live verifier) could grep for. This module
// is the one seam every one of those sites now routes through: one canonical log line, one
// optional beacon callback, then the SAME close/terminate call the site used to make directly —
// behavior stays byte-identical (same code, same reason, same ordering), only the attribution is
// new.
//
// Scope, HARD: this module does not decide WHETHER to close a socket, only attributes a close a
// caller has already decided to make. It never reaches into session state, the geometry lease, or
// any reconnect/reconciler logic — a source-contract grep (this file's own text) can prove that.

function _shortId(value) {
  return String(value || '').slice(0, 8);
}

// The socket's declared surface, if it announced one. The hub dials the box as a peer with
// client-info `surface: 'machine-hub'` (lib/remote-machine-create.js), and lib/client-build-info.js
// keeps the field, so server/parts/38-handle-client.js lands it on `ws.clientBuild.surface` --
// the same field the client-attach diagnostic spreads. `ws.surface` is accepted as a direct
// fallback for a caller that set it another way. Omitted ('' ) when neither is reachable.
function _socketSurface(ws) {
  const build = ws && ws.clientBuild;
  const raw = (build && typeof build === 'object' && build.surface) || (ws && ws.surface);
  return typeof raw === 'string' ? raw.slice(0, 32) : '';
}

// Process-wide default beacon (server.js's file-size ratchet makes wiring `beacon:`/`closeBeacon`
// at every one of the six call sites expensive line-count-wise): set once via
// setDefaultWsCloseBeacon(_wsCloseBeacon), used by every attributedClose/attributedTerminate call
// that does not pass its own `beacon` option. Test harnesses that never call the setter keep
// today's no-beacon behavior (null default), so this is additive, not a hidden behavior change.
let _defaultBeacon = null;
function setDefaultWsCloseBeacon(fn) { _defaultBeacon = typeof fn === 'function' ? fn : null; }

// attributedClose(ws, { code, reason, initiator, sessionId, clientId, log, beacon })
// Logs one line, invokes `beacon` (if provided) with the attribution payload, then calls
// ws.close(code, reason) exactly as the call site used to. Never throws: a beacon/log failure
// must not prevent the close it is merely describing.
function attributedClose(ws, opts = {}) {
  const {
    code,
    reason = '',
    initiator = 'unknown',
    sessionId = '',
    clientId = '',
    log = console.error,
    beacon = _defaultBeacon,
  } = opts;
  try {
    log(`[ws-close] code=${code} initiator=${initiator} session=${_shortId(sessionId)} client=${_shortId(clientId)} reason=${reason}`);
  } catch {
    /* expected: a logging failure must never block the close below */
  }
  if (typeof beacon === 'function') {
    try {
      const payload = { code, initiator, sessionId, clientId };
      const surface = _socketSurface(ws);
      if (surface) payload.surface = surface;
      beacon(payload);
    } catch {
      /* expected: a beacon failure is diagnostic-only and must never block the close below */
    }
  }
  ws.close(code, reason);
}

// attributedTerminate(ws, { initiator, sessionId, clientId, log, beacon })
// Same contract as attributedClose, but for the hard ws.terminate() path (no code/reason exist
// on a terminate — the log line prints code=terminate and beacon gets code: 'terminate').
function attributedTerminate(ws, opts = {}) {
  const {
    initiator = 'unknown',
    sessionId = '',
    clientId = '',
    log = console.error,
    beacon = _defaultBeacon,
  } = opts;
  try {
    log(`[ws-close] code=terminate initiator=${initiator} session=${_shortId(sessionId)} client=${_shortId(clientId)} reason=`);
  } catch {
    /* expected: a logging failure must never block the terminate below */
  }
  if (typeof beacon === 'function') {
    try {
      const payload = { code: 'terminate', initiator, sessionId, clientId };
      const surface = _socketSurface(ws);
      if (surface) payload.surface = surface;
      beacon(payload);
    } catch {
      /* expected: a beacon failure is diagnostic-only and must never block the terminate below */
    }
  }
  ws.terminate();
}

// createWsCloseBeacon(recordSessionDiagnostic) -> beacon function suitable for the `beacon` opt
// above. Factored out of server.js (which is file-size-frozen) rather than a bare function
// declaration there -- routes every attributed close through the SAME
// reconnect-diag/telemetry path 'terminal-geometry-owner-revoked' already uses.
//
// A socket killed by the pong reaper (server/init/12.js, initiator:'reaper') or by a
// graceful shutdown has NO sessionId, so the old `if (!sessionId) return;` left its close
// unattributed -- the client only ever reported code:1006. When there is a clientId but no
// sessionId, the row is recorded under the synthetic session id 'global' (the same id the client
// close beacon already uses, lib/client-diag-handler.js) so the page socket's death is still
// named. A close with neither a session nor a client (pre-handshake) is still unattributed.
function createWsCloseBeacon(recordSessionDiagnostic) {
  return function wsCloseBeacon({ code, initiator, sessionId, clientId, surface } = {}) {
    const details = { code, initiator, clientId: String(clientId || '').slice(0, 12) };
    if (typeof surface === 'string' && surface) details.surface = surface.slice(0, 32);
    if (sessionId) {
      recordSessionDiagnostic(sessionId, 'ws-close-attributed', details);
      return;
    }
    if (!clientId) return; // no session AND no client to attribute this close to (pre-handshake)
    recordSessionDiagnostic('global', 'ws-close-attributed', details);
  };
}

module.exports = { attributedClose, attributedTerminate, createWsCloseBeacon, setDefaultWsCloseBeacon };
