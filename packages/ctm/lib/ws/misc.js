'use strict';

// First extraction slice out of server.js's monolithic `_wsMessageHandler`
// switch. Owns the
// lowest-entanglement WS message types: client build/theme/error/diag
// reporting, session rename, session cwd observation, the session list
// snapshot, and the per-session surface preference setter. None of these
// touch terminal input/activation, session create/resume, the
// Memda message pipeline, or approvals — see the extraction report
// for the full 74-case entanglement survey that this slice was chosen from.
//
// Seven of the original eight handlers are VERBATIM delegates: the legacy
// switch case was already a one-line call into a top-level server.js
// function taking the socket as its first argument, so moving the case body
// here just swaps that argument for the ctx field carrying the same socket.
// 'session-surface-preference' is the exception — its logic was inline in
// the switch, so the full case body (verbatim) lives here, with its
// top-level dependencies (sessions map, dbModule, agent-type helpers,
// broadcastSessionList) threaded through configure(deps) instead of closed
// over.
//
// Added an inline-moved 'ping' handler — same pattern
// as 'session-surface-preference': case body moved verbatim.
// A later change deleted its `vis` field
// and the sibling 'client-visibility' handler entirely — view is the only visibility input.

const { registerWsHandlers } = require('../ws-router');
const relaySocketRetirement = require('../relay-socket-retirement');
const relayInputDedupe = require('../relay-input-dedupe');
const phoneSocketLedger = require('../phone-socket-ledger');

let _deps = null;

// The client
// `presence-beat` — reason `input` -> noteInput, `visible`/`hidden` -> noteVisibility. Resolved
// lazily and tolerantly, matching lib/ws/input.js, so a harness with a stub `require` is unaffected.
let _presenceRuntime;
function _presence() {
  if (_presenceRuntime === undefined) {
    try {
      _presenceRuntime = require('../owner-presence-runtime');
    } catch {
      _presenceRuntime = null; // expected: a stub-require harness cannot resolve the presence runtime
    }
  }
  return _presenceRuntime;
}

// The BOX
// side of the presence lane — the ws message the HUB dialled in with (lib/remote-machine-link.js
// `_sendUpstream` on a CONTROL link). `viaInstanceId` is the socket's AUTHENTICATED peer id, so the
// receiver's rule (the last element of `hops` must equal the delivering peer) holds. Resolved
// lazily and tolerantly like `_presence()` above.
let _presenceLink;
function _presenceLinkModule() {
  if (_presenceLink === undefined) {
    try {
      _presenceLink = require('../owner-presence-link');
    } catch {
      _presenceLink = null; // expected: a stub-require harness cannot resolve the presence link
    }
  }
  return _presenceLink;
}

// Called once at boot (mirrors lib/api/worktrees.js's configure() pattern).
// Keep this list minimal and explicit — no ambient server.js globals.
function configure({
  handleClientInfo,
  handleClientThemeReport,
  handleClientErrorRollup,
  handleClientDiag,
  handleSurfaceDigestProbe,
  handleRename,
  handleUpdateSessionCwd,
  handleList,
  sessions,
  dbModule,
  normalizeAgentType,
  detectAgentType,
  getAgentSurfaceIds,
  broadcastSessionList,
  getWsClients = () => [],
  recordSessionDiagnostic = () => {},
  terminateSupersededSocket = () => {},
} = {}) {
  _deps = {
    handleClientInfo,
    handleClientThemeReport,
    handleClientErrorRollup,
    handleClientDiag,
    handleSurfaceDigestProbe,
    handleRename,
    handleUpdateSessionCwd,
    handleList,
    sessions,
    dbModule,
    normalizeAgentType,
    detectAgentType,
    getAgentSurfaceIds,
    broadcastSessionList,
    getWsClients,
    recordSessionDiagnostic,
    terminateSupersededSocket,
  };
}

async function handleSessionSurfacePreference(ctx, msg) {
  const sessionId = String(msg.id || '').trim();
  const surface = String(msg.surface || '').trim().toLowerCase();
  // ctx.getSession (server-state.js accessor) replaces the raw
  // _deps.sessions.get — same lookup, still branches on undefined below
  // (this call site never threw on missing), so plain getSession, not
  // requireSession.
  const session = ctx.getSession(sessionId);
  const reply = (payload) => {
    if (ctx.ws.readyState === 1) ctx.send(JSON.stringify({
      type: 'session-surface-preference', id: sessionId, ...payload,
    }));
  };
  if (!session) {
    reply({ ok: false, code: 'session_not_found' });
    return;
  }
  const agentType = session.type === 'memda'
    ? 'memda'
    : (_deps.normalizeAgentType(session.agentType || session._providerId)
      || _deps.detectAgentType(session.cmd || '') || 'shell');
  if (!_deps.getAgentSurfaceIds(agentType).includes(surface)) {
    reply({ ok: false, code: 'unsupported_session_surface', surface });
    return;
  }
  try {
    const saved = await _deps.dbModule.upsertSessionSurfacePreference({
      ctmSessionId: sessionId,
      agentType,
      surface,
      source: msg.source || 'user',
    });
    session._surfacePreference = saved;
    session._surfacePreferenceLoaded = true;
    delete session._lightPayloadMemo;
    reply({ ok: true, surface });
    _deps.broadcastSessionList(false, { reason: 'surface-preference' });
  } catch (error) {
    reply({ ok: false, code: 'surface_preference_failed', message: error.message });
  }
}

// The `vis` field on
// ping and the whole client-visibility message are deleted -- view is the only visibility
// input the server accepts, and it infers nothing else about a client.
function handlePing(ctx, msg) {
  if (ctx.ws.readyState !== 1) return;
  const now = Date.now();
  ctx.ws.isAlive = true;
  ctx.ws.lastClientHealthBeatAt = now;
  try { ctx.send({ type: 'pong', nonce: msg.nonce || '', timestamp: now }); } catch {}
}

// The phone's
// socket-end ring, sent ONCE right after a `hello` (public/m/app.js keeps the ring, this is the
// receiving end). Fire-and-forget telemetry — no reply is written. Every field is untrusted, so
// all of it is validated in lib/phone-socket-ledger.js; `transport` is derived HERE from the
// socket's own ingress provenance and never read from the frame.
function handleClientSocketReport(ctx, msg) {
  phoneSocketLedger.record(msg?.entries, { clientId: ctx.ws?.clientId, transport: phoneSocketLedger.deriveTransport(ctx.ws) });
}

function register() {
  registerWsHandlers('misc', {
    // A dialing hub names the
    // box sockets IT abandoned for this machine (peer client-info `supersedesSocketGenerations`).
    // Terminate exactly those BEFORE handleClientInfo and before any attach on this connection --
    // client-info precedes every attach, and terminate() leaves readyState CLOSING synchronously,
    // so the next message on THIS socket is no longer judged a secondary viewer of the socket it
    // replaced. Only same-principal, open, listed sockets qualify: a hub can never close another
    // hub's socket, nor a local tab's. Lives here (unsplit lib/) rather than in the split server
    // parts, whose statements must keep their stored line spans (tools/logical-source.js).
    'client-info': async (ctx, msg) => {
      if (ctx.ws && msg) {
        relaySocketRetirement.supersedeOnClientInfo({
          requester: ctx.ws,
          msg,
          sessions: _deps.sessions,
          sockets: _deps.getWsClients(),
          recordSessionDiagnostic: _deps.recordSessionDiagnostic,
          terminate: _deps.terminateSupersededSocket,
        });
        // The hub names the
        // lineage whose relayed inputs this socket is now CURRENT for, beside the supersede above, so a
        // half-open OLD socket's late frame is dropped `staleSocket` before any PTY write. A client-info
        // with no `relayInputLineage` (an older hub, a local tab) is a no-op.
        relayInputDedupe.noteCurrentRelaySocket(
          msg.terminalCapabilities && msg.terminalCapabilities.relayInputLineage,
          ctx.ws,
        );
      }
      return _deps.handleClientInfo(ctx.ws, msg);
    },
    'client-theme-report': async (ctx, msg) => _deps.handleClientThemeReport(ctx.ws, msg),
    'client-error-rollup': async (ctx, msg) => _deps.handleClientErrorRollup(ctx.ws, msg),
    'client-diag': async (ctx, msg) => _deps.handleClientDiag(ctx.ws, msg),
    // The relayable
    // companion of the hub-local `surface-digest-mismatch` client-diag above — one-way telemetry for
    // the machine that owns the mirror (lib/surface-digest-probe.js). No reply is written.
    'surface-digest-probe': async (ctx, msg) => _deps.handleSurfaceDigestProbe(ctx.ws, msg),
    'rename': async (ctx, msg) => _deps.handleRename(ctx.ws, msg),
    'update-session-cwd': async (ctx, msg) => _deps.handleUpdateSessionCwd(ctx.ws, msg),
    'list': async (ctx) => _deps.handleList(ctx.ws),
    'session-surface-preference': handleSessionSurfacePreference,
    'ping': async (ctx, msg) => handlePing(ctx, msg),
    'client-socket-report': async (ctx, msg) => handleClientSocketReport(ctx, msg),
    // The client presence-beat. The runtime ignores the client's `at` and stamps receipt
    // time itself; only an owner-door socket (lib/prompt-origin-runtime.js#classifyDoor) is recorded,
    // and the auth rule (lib/auth-rules/init/01.js) refuses a machine principal before it gets here.
    'presence-beat': async (ctx, msg) => { _presence()?.noteBeat(ctx.ws, msg); },
    // The hub's whole-set owner-presence frame, delivered on the CONTROL socket it
    // dialled. The auth rule (lib/auth-rules/init/01.js) admits only the peer-control bearer before
    // this runs; the link module validates/dedups it in the pure model and forwards it on this box's
    // own legs. `ctx.ws.auth.peerInstanceId` is the delivering peer (never a header).
    'owner-presence': async (ctx, msg) => { _presenceLinkModule()?.noteInbound(msg, ctx.ws); },
  });
}

module.exports = { configure, register };
