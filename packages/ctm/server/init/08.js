const S = require('../state');
const wsOutbound = require('../parts/01-ws-outbound');
const completeRestore = require('../parts/03-complete-restore');
const pdbOwner = require('../parts/05-db-owner');
const dispatchMobile = require('../parts/07-dispatch-mobile');
const notifyConversation = require('../parts/09-notify-conversation');
const checkpointWal = require('../parts/10-checkpoint-wal');
const authorizeWs = require('../parts/11-authorize-ws');
const remoteTerminal = require('../parts/13-remote-terminal');
const recordRuntime = require('../parts/14-record-runtime');
const scheduleRecent = require('../parts/17-schedule-recent');
const markServer = require('../parts/19-mark-server');
const loadMessages = require('../parts/23-load-messages');
const broadcastAnalysis = require('../parts/25-broadcast-analysis');
const recordLifecycle = require('../parts/26-record-lifecycle');
const stateSync = require('../parts/27-state-sync');
// The persisted per-peer × stream × direction byte ledger (lib/peer-traffic-accounting.js).
const { noteBytes } = require('../../lib/peer-traffic-accounting');
const terminalTail = require('../parts/28-terminal-tail');
const waitState = require('../parts/30-wait-state');
const laneApprovals = require('../../lib/program/lane-approvals');
const resolveMemda = require('../parts/31-resolve-memda');
const cachedSnapshot = require('../parts/35-cached-snapshot');
const imageDelivery = require('../parts/36-image-delivery');
const executeGeometry = require('../parts/37-execute-geometry');
const handleClient = require('../parts/38-handle-client');
const readStored = require('../parts/41-read-stored');
const createHost = require('../parts/56-create-host');
const apiDiagnostics = require('../parts/58-api-diagnostics');
const crypto = require('crypto');
// The in-memory owner
// presence runtime. Configured ONCE here — the self identity is the same id + display name the
// instance manifest publishes (via the hub bridge, built later in the ladder), read lazily per call.
const ownerPresenceRuntime = require('../../lib/owner-presence-runtime');
ownerPresenceRuntime.configure({
  selfIdentity: () => {
    try { return S.hubBridge.selfIdentity(); }
    catch { return { instanceId: '', displayName: null }; } // expected: a pre-hub-bridge read keeps the empty identity
  },
});
// The
// propagation edge. Configured ONCE here beside the runtime; every reader is a LAZY closure over `S`
// (the hub bridge, the link registry and `S.wss` are all built later in the ladder), so nothing is
// read before boot finishes. The keepalive rides THIS file's existing 30 s `timer:memda-work-heartbeat`
// tick below — no new timer — and the change debounce lives in the module.
const ownerPresenceLink = require('../../lib/owner-presence-link');
ownerPresenceLink.configure({
  presence: () => ownerPresenceRuntime.getOwnerPresence(),
  isEnabled: () => ownerPresenceRuntime.enabled(),
  // Both directions of the CONTROL lane: the sockets a PEER opened to us, and the links WE opened as a
  // hub (lib/remote-machine-link.js `listLinks()`, filtered to `kind === 'control'` by the module).
  inboundControlSockets: () => (S.wss ? S.wss.clients : []),
  outboundControlLinks: () => require('../../lib/remote-machine-link').listLinks(),
  sendToSocket: (ws, json) => wsOutbound._wsSend(ws, json),
  sendOnLink: (link, json) => require('../../lib/remote-machine-link').sendUpstream(link, JSON.parse(json)), // through the link's ONE upstream write (wire accounting + health)
});
// Hand lib/peer-process.js the db module its routed ledger writer
// (lib/session-links.js#recordSessionLinkRouted) needs, so that module carries no `require('./db')` —
// the hub edge the test-reach lint's `hubFilesOver25Pct` ceiling rejects (the lib/api/lane-probe.js
// precedent). Configured ONCE here, the file that builds the WS snapshot peer-process attributes; the
// write is best-effort (recordLinkForSocket reports and swallows a fault), so an absent seam can never
// touch a frame.
require('../../lib/peer-process').setDbModule(S.dbModule);
const MEMDA_WORK_HEARTBEAT_MS = 30_000;
// The deferred phone push's guaranteed re-check rides THIS file's existing 30 s heartbeat below. The
// idle prober (lib/idle-notify.js#checkIdleNotify) also flushes, but it only runs while a session is
// probed, so a quiet machine could hold a deferred push indefinitely — this tick closes that gap. No
// new timer; the call is never awaited into the tick and never throws (its own try/catch).
const idleNotify = require('../../lib/idle-notify');



// Escalate blocked rows that were ALREADY stale before this boot — ANY reason,
// not just the queue-autosend allowlist, so a stuck choice/approval row also
// becomes visible instead of sitting silently forever. This never delivers
// anything (delivery only happens through _autoDriveBlockedSubmissions on a
// live trigger); it only turns an invisible stuck row into a visible one.
setImmediate(() => {
  Promise.resolve(S.rootPromptFlow ? S.rootPromptFlow.reconcileMissingMarkers() : Promise.reject(new Error('rootPromptFlow unavailable (boot degraded)'))).catch((error) => { // REPORT: a degraded boot (S.rootPromptFlow unset) reports the missing sweep, never throws out of this setImmediate
    wsOutbound.recordSessionDiagnostic('', 'root-prompt-boot-marker-sweep-error', {
      error: error && error.message ? error.message : String(error || ''),
    });
  });
  if (S.CTM_QUEUE_AUTOSEND_ENABLED) {
    let staleBlocked = [];
    try {
      staleBlocked = S.remoteRelayStore.listStaleBlockedSubmissions(S.dbModule.getDb(), {
        olderThanMs: S.CTM_QUEUE_AUTOSEND_MAX_AGE_MS,
      });
    } catch (error) {
      wsOutbound.recordSessionDiagnostic('', 'queue-autosend-boot-sweep-list-error', {
        error: error && error.message ? error.message : String(error || ''),
      });
      return;
    }
    for (const row of staleBlocked) {
      remoteTerminal._storeRemoteSubmissionStatus(row.session_id, row.message_id, 'needs_attention', {
        reason: 'autosend_age_exceeded',
        message: 'CTM could not deliver this queued prompt automatically. Please resend it.',
        source: row.result?.source || 'unknown',
        evidenceSource: 'boot-sweep',
      }).catch((error) => {
        wsOutbound.recordSessionDiagnostic(row.session_id, 'remote-submission-boot-sweep-error', {
          messageId: row.message_id, error: error.message,
        });
      });
    }
  }
});

// The activation `source` values that reach _startDeferredRestoreSession
// are normalized by lib/session-lifecycle.js's normalizeActivationSource() into exactly
// ACTIVATION_SOURCES = ['input', 'attach', 'snapshot', 'reflow', 'auto-resume',
// 'remote-activate', 'queued-input', 'prewarm'] (anything unrecognized falls back to
// 'attach'). Of those, only 'input', 'remote-activate' and 'queued-input' correspond to a
// real user action — a person typed, or a message the user actually sent is being
// delivered/queued for delivery. 'attach' and 'snapshot' fire on reconnect/reload/tab-switch
// without requiring a click (ambiguous — deny). 'reflow' is a resize echo (deny).
// 'auto-resume' and 'prewarm' are explicitly background (deny). Under-stamping is
// recoverable (the next real user action stamps); over-stamping is the bug this closes.
S.USER_ACTIVATION_SOURCES = new Set(['input', 'remote-activate', 'queued-input']);

// ── BUNDLE DRIFT ──
// A Claude whose RUNNING process predates the hub's tree never gains the skills (host adoption keeps
// it alive across box restarts). Remedy: the lead-model switch's manual-park -> deferred-restore pair
// (lib/lead-model-switch-runtime.js:565-597), which re-applies the CURRENT tree at spawn. Never a typed
// `/add-dir`, never a force-park, no flag, no client code. `_driftPending` = the deferred state.
S._driftPending = new Map(); // sessionId -> protections[] the gate refused with
S._driftAttempts = new Map(); // sessionId -> { expected, count } (the two-attempt budget)
S._driftReconcilePromise = null;
S._stateSyncViewingKeys = new Map();

// Settle window for releasing a restore frame-hold once the resume repaint quiets down (re-armed by each
// output chunk in the PTY path), capped by a max so a continuously-streaming agent still releases.
S.STATE_SYNC_RESTORE_REPAINT_SETTLE_MS = Math.max(60, Number(process.env.CTM_STATE_SYNC_RESTORE_SETTLE_MS) || 250);
// This cap can hold paint for up to seconds per activation, so it is kept small.
// CTM_RESUME_REPLAY_DEDUP=0 restores the legacy 2500ms default; an explicit
// CTM_STATE_SYNC_RESTORE_MAX_MS always overrides either default.
S.STATE_SYNC_RESTORE_REPAINT_MAX_MS = Math.max(
  S.STATE_SYNC_RESTORE_REPAINT_SETTLE_MS * 4,
  Number(process.env.CTM_STATE_SYNC_RESTORE_MAX_MS) || S._resolveRestoreRepaintHoldCapMs({
    enabled: S.RESUME_REPLAY_DEDUP_ENABLED,
    reducedMs: 800,
    legacyMs: 2500,
  }),
);
// The off-LAN peer tunnel is
// dispatched BEFORE the `/ws` router on every ingress target — a signed `GET /api/hub-bridge/tunnel`
// upgrade is spliced to a target's LAN listener, and every other upgrade reaches
// `stateSync._handleWebSocketUpgrade` unchanged. The wrapper is built ONCE here and applied at each
// attach site (primary listeners, the reach app server, the LAN listener), so this file changes only
// the expression at each site.
// A peer tunnel's close reports ONE bidirectional byte total
// (lib/peer-tunnel.js sums both directions into `bytes`), so it is recorded under stream 'tunnel'
// and direction 'in' by convention — the total is not split, and re-labelling it 'in' is the agreed
// reading, not a claim that the bytes flowed one way.
const noteTunnelBytes = (callerId, bytes) => noteBytes({ peerId: callerId, stream: 'tunnel', direction: 'in', bytes });
const _peerTunnelUpgrade = require('../../lib/peer-tunnel').wrapUpgradeHandler(stateSync._handleWebSocketUpgrade, {
  countBytes: noteTunnelBytes,
});
for (const listener of S._listenerServers) {
  listener.server.on('upgrade', _peerTunnelUpgrade);
}
// The unbound reach app
// server (server/init/06.js `S._reachAppServer`) is an ingress target too, so it needs the SAME
// upgrade handler — a WebSocket arriving through a reach CONNECT stream (a tunnelled WS, and the
// reach attach itself) is answered here, exactly as on a listener. Without this the tunnelled
// upgrade would be answered by nothing at all — Node's HTTP server closes a socket that carries an
// Upgrade it has no handler for, so every WS through the link would break.
if (S._reachAppServer) S._reachAppServer.on('upgrade', _peerTunnelUpgrade);
// The LAN listener
// (server/init/06.js) serves the SAME WebSocket router as the primary listeners, wrapped in the
// machines-only rule. It is started asynchronously, so this is the attach point — the module holds
// the wrapper for a server that does not exist yet, and attaching is idempotent per server.
//
// The refusal lives HERE, at the upgrade boundary, rather than in the `S.wss.on('connection')` auth
// block further down, for two reasons: that arrow is already at its function-size baseline (it may
// not grow by a single line), and refusing before `handleUpgrade` is strictly stronger — a browser
// cookie, an owner ticket, a device token or a credential-less peer gets the same 403 the HTTP gate
// gives and never becomes a WebSocket at all. The mark and the rule are lib/lan-listener.js's.
function _lanUpgradeHandler(req, socket, head) {
  if (!authorizeWs._isLanIngressRequest(req)) {
    stateSync._handleWebSocketUpgrade(req, socket, head);
    return;
  }
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const refuse = (lanAuth) => {
    const refusal = authorizeWs._lanMachinesOnlyRefusal(req, lanAuth);
    if (!refusal) {
      stateSync._handleWebSocketUpgrade(req, socket, head);
      return;
    }
    authorizeWs._auditAuthDecision({
      req: { socket: { remoteAddress: authorizeWs._remoteIpFromReq(req) }, headers: { 'user-agent': req.headers?.['user-agent'] || '' } },
      auth: lanAuth,
      rule: null,
      decision: refusal,
      wsType: 'handshake',
      action: 'ws_lan_machines_only',
    });
    // The HTTP shape of a refusal, on the socket the upgrade arrived on: the handshake never
    // completes, so there is no WebSocket to close and no ticket was ever consumed.
    const body = JSON.stringify({ error: refusal.code });
    try {
      socket.write(`HTTP/1.1 ${refusal.status} Forbidden\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    } catch { /* expected: a peer that already vanished owns nothing to answer; the destroy below is the whole release. */ }
    socket.destroy();
  };
  try {
    Promise.resolve(authorizeWs._legacyAuthContextForRequest(req, url)).then(refuse, () => {
      try { socket.destroy(); } catch { /* expected: the failed resolution already refused this peer; nothing is left to release. */ }
    });
  } catch {
    // expected: a synchronous resolution failure is the same refusal as a rejected one — the peer
    // gets no handshake and the socket is released here.
    try { socket.destroy(); } catch { /* expected: already released. */ }
  }
}
// Installed through the pairing
// window rather than straight onto the listener module, so a listener that opens LATER — the
// unpooled machine showing a pairing code — gets the same router. The window forwards to
// lib/lan-listener.js's own `setLanUpgradeHandler`, which stays the one seam.
//
// The LAN listener is an ingress
// target too, so the tunnel wrapper is applied here as well (dispatched before the machines-only
// rule, exactly like the primary listeners).
const _lanPeerTunnelUpgrade = require('../../lib/peer-tunnel').wrapUpgradeHandler(_lanUpgradeHandler, {
  countBytes: noteTunnelBytes, // the SAME 'tunnel'/'in' reading as the primary-listener wrapper above
});
if (S._lanPairingWindow) S._lanPairingWindow.setUpgradeHandler(_lanPeerTunnelUpgrade);
else require('../../lib/lan-listener').setLanUpgradeHandler(_lanPeerTunnelUpgrade);

S._pairingHealthCache = { checkedAt: 0, payload: null, inFlight: null };
// Origins a test harness declared pairable (apiDiagnosticsTestPairableOrigins*; test-diagnostics guard only).
S._declaredPairableOrigins = new Set();

// Notify browser clients when hotkey daemon captures a screenshot
S.sessionEvents.on('screenshot-captured', (result) => {
  const payload = JSON.stringify({ type: 'screenshot-captured', ...result });
  for (const client of S.wss.clients) {
    if (client.readyState === 1) wsOutbound._wsSend(client, payload);
  }
});

// A capture that failed to
// save is broadcast so the focused window shows an error toast instead of the capture being
// silently lost. Mirrors the 'screenshot-captured' forwarder above.
S.sessionEvents.on('screenshot-failed', (result) => {
  const payload = JSON.stringify({ type: 'screenshot-failed', ...result });
  for (const client of S.wss.clients) {
    if (client.readyState === 1) wsOutbound._wsSend(client, payload);
  }
});

// --- Telemetry receiver (OTLP logs + agent hooks → session.status broadcasts) ---
// Lifecycle hooks into the existing session bus: watch on create, clear on exit.
S.telemetryReceiver = require('../../lib/telemetry-receiver'); { const __split_t = require('../../lib/otel-status'); S.buildOtelAgentStatus = __split_t.buildOtelAgentStatus; }
S.telemetryReceiver.init(
  (msg) => {
    if (msg && msg.type === 'session.status-evidence' && msg.id) {
      // Background-set evidence: ledger only, no turn adapter, never forwarded to browsers.
      const session = S.sessions.get(msg.id);
      if (session && msg.ledger && markServer._sessionSupportsActiveTurnLifecycle(session)) {
        S.statusRuntime.recordTypedStatus(S._statusLedgerFor(session), msg.ledger, msg.timestamp || Date.now(), { session, recordDiagnostic: (sid, kind, detail) => wsOutbound.recordSessionDiagnostic(sid, kind, detail) });
      }
      return;
    }
    if (msg && msg.type === 'session.status' && msg.id) {
      const session = S.sessions.get(msg.id);
      const ts = markServer._activeTurnObservedMs(msg.timestamp, Date.now(), session, 'telemetryStatusAt') || Date.now();
      if (session) {
        // Typed evidence rides the message as a non-enumerable `ledger`; the adapters below keep
        // only their legacy side effects (ledger:false) so the ledger sees each hook exactly once.
        if (msg.ledger && markServer._sessionSupportsActiveTurnLifecycle(session)) {
          S.statusRuntime.recordTypedStatus(S._statusLedgerFor(session), msg.ledger, ts, { session, recordDiagnostic: (sid, kind, detail) => wsOutbound.recordSessionDiagnostic(sid, kind, detail) });
          S._syncWaitFields(session, msg.ledger, ts);
        }
        if (msg.working) markServer._markServerSessionTurnEvidence(session, ts, msg.source || 'telemetry-status', { ledger: false });
        else {
          markServer._markServerSessionTurnClosed(session, ts, msg.source || 'telemetry-status', { ledger: false });
          // Hook-driven idle (e.g. Claude Code's Stop hook → working:false) is the
          // turn-finish path for hook-equipped agents — it bypasses the scrape-based
          // 'finished' branch (only Codex exports detectTurnFinished). Force the same
          // clean final render here so a finished Claude turn doesn't stick on a stale
          // mid-repaint frame. One-shot-per-turn dedupes if both paths fire for a turn.
          if (typeof session._forceCleanFinalRenderOnIdle === 'function') {
            session._forceCleanFinalRenderOnIdle(msg.id, msg.source || 'telemetry-status');
          }
          // Hook-driven plan-card probe: a finished Claude plan turn often paints
          // its ExitPlanMode card right around the Stop hook. Probe the
          // authoritative viewport shortly after so the card is detected and
          // converged without waiting on the ~2.5 s idle-quiet timer.
          if (typeof session._maybeDetectPlanCardNow === 'function') {
            setTimeout(() => { try { session._maybeDetectPlanCardNow('hook-stop'); } catch {} }, 150);
            setTimeout(() => { try { session._maybeDetectPlanCardNow('hook-stop'); } catch {} }, 700);
          }
        }
      }
    }
    // Route receiver broadcasts through the same WS fan-out as the rest of CTM.
    const payload = JSON.stringify(msg);
    for (const client of S.wss.clients) if (client.readyState === 1) wsOutbound._wsSend(client, payload);
  },
  () => S.sessions,
  loadMessages._persistTelemetrySessionToken,
  markServer._markServerSessionHookActivity, (id, obs) => S.observeClaudeModel(id, obs),
  undefined, (session) => S._statusBindings.markHookObserved(session), (id, agentType, route, payload) => S._codingSessionModelRuntime.observeHook(id, agentType, route, payload),
);
S.sessionEvents.on('session:created', ({ id, cmd, args }) => {
  const liveModelSession = S._getLiveModelSession(id); if (liveModelSession && S._codingSessionModelRuntime.snapshot(liveModelSession, S.detectAgentType(cmd || ''))) void S._codingSessionModelRuntime.hydrate(liveModelSession); const presetId = S.detectPresetId(cmd);
  if (!presetId) return;
  const preset = S.getPreset(presetId);
  if (preset?.liveStatusMode === 'terminal') return;
  // The watchdog's purpose is first-spawn onboarding: prompt the user to
  // install hooks when no telemetry/hook activity arrives within 10s. Skip
  // it in two cases where firing would be a false positive:
  //   1. Hooks are already installed for this CTM port — activity will
  //      arrive eventually; the toast adds no value.
  //   2. The spawn is a `--resume` of an existing session — by definition
  //      not a first spawn. A resumed idle session emits no hook/OTEL until
  //      the user types again, so the 10s timer always loses against an
  //      inactive user, producing a spurious "needs setup" toast on every
  //      CTM restart for users with idle resumed sessions.
  let hooksInstalled = false;
  try { hooksInstalled = S.agentHooksInstaller.isInstalled(presetId, S.PORT); } catch { /* fall through */ }
  if (hooksInstalled) return;
  const argList = Array.isArray(args) ? args : [];
  const isResume = argList.includes('--resume') || argList.includes('-r') || argList.includes('--continue') || argList.includes('-c') || argList.includes('--session');
  if (isResume) return;
  const bin = presetId === 'claude-code' ? 'claude' : presetId === 'gemini-cli' ? 'gemini' : presetId === 'opencode' ? 'opencode' : 'codex';
  S.telemetryReceiver.watchSession(id, bin);
});
S.sessionEvents.on('session:exited', ({ id }) => { S.telemetryReceiver.clear(id); });
S.sessionEvents.on('session:crashed', ({ id }) => { S.telemetryReceiver.clear(id); });
S.sessionEvents.on('session:crashed', ({ id, exitCode, signal }) => {
  if (!S.sessionPolicy(S.sessions.get(id)).humanAttention) return; // no mobile push for a headless worker
  dispatchMobile.dispatchMobileNotification(S.mobileNotifications.notifySessionCrashed({
    sessionId: id,
    exitCode,
    signal,
    createdAt: Date.now(),
  }));
});
S.sessionEvents.on('session:exited', ({ id, exitCode, signal, intentional }) => {
  if (intentional) return;
  const session = S.sessions.get(id);
  if (!S.sessionPolicy(session).humanAttention) return; // no mobile push for a headless worker
  const startedAt = Number(session?._ctmOriginalCreatedAt || session?.createdAt || Date.now());
  dispatchMobile.dispatchMobileNotification(S.mobileNotifications.notifySessionFinished({
    sessionId: id,
    exitCode,
    signal,
    runtimeMs: Math.max(0, Date.now() - startedAt),
    createdAt: Date.now(),
  }));
});




S.TERMINAL_TAIL_MAX_CHARS = 14 * 1024;
S.WS_SEND_BUFFER_HIGH_WATER_BYTES = 1024 * 1024;
S._terminalTailSubscribers = new Map(); // ctmSessionId -> Set<WebSocket>
S._terminalTailState = new Map(); // ctmSessionId -> { seq, text, timer, inFlight, dirty }

S._agentWebStreamIngress = S.createAgentWebStreamIngress({
  recordCanonicalEvent: (ctmSessionId, evt, context) => (
    S.agentSessionKernel.recordCanonicalEvent(S.dbModule, ctmSessionId, evt, context)
  ),
});

S._onTailDirty = ({ id }) => { if (id && terminalTail._terminalTailSubscribersFor(id).size) terminalTail._scheduleTerminalTailFlush(id); }; // payload-free "screen may have changed" mark; session:output (held-output paths) means the same
S.sessionEvents.on('session:tail-dirty', S._onTailDirty);
S.sessionEvents.on('session:output', S._onTailDirty);
S.sessionEvents.on('session:exited', ({ id }) => {
  if (id) terminalTail._scheduleTerminalTailFlush(id, 0);
});
S.sessionEvents.on('session:crashed', ({ id }) => {
  if (id) terminalTail._scheduleTerminalTailFlush(id, 0);
});

S.wss.on('connection', async (ws, req) => {
  // Count tunnel-sourced WebSocket egress
  // (bytes sampled from ws._socket.bytesWritten every 60 s and at close); local sockets
  // are never counted. The classification came from the upgrade (forwarded headers)
  // — never from this request's Host.
  if (ws.tunnelClass && ws.tunnelClass.kind !== 'local') { S._tunnelEgressLedger.trackWs(ws, req, ws.tunnelClass); S._tunnelLaneGovernor.track(ws); } // Ledger + lane governor share the classification: a local socket is never counted nor governed
  const url = new URL(req.url, `http://${req.headers.host}`);
  const reqSnapshot = {
    socket: { remoteAddress: authorizeWs._remoteIpFromReq(req) },
    // X-CTM-Forwarded-By joins the snapshot so the WS create path can apply the
    // one-hop guard (lib/remote-machine-create.js forwardRemoteCreate reads it off ctx.ws here).
    headers: {
      'user-agent': req.headers?.['user-agent'] || '',
      'x-ctm-forwarded-by': req.headers?.['x-ctm-forwarded-by'] || '', 'origin': req.headers?.origin || '', // The browser/CLI discriminator peer-process reads as ws._ctmRequest.headers.origin; sharing this line keeps the handler inside its function-size budget
    },
  };
  const cfDecision = S.cloudflareAccessVerifier.verifyRequestSync(req, { isLocalhost: authorizeWs.isLocalhost });
  if (!cfDecision.ok) {
    authorizeWs._auditAuthDecision({
      req: reqSnapshot,
      auth: null,
      rule: { scope: 'read', mutation: true },
      decision: { ok: false, status: 403, code: cfDecision.code || 'cloudflare_access_denied' },
      wsType: 'handshake',
      action: 'ws_cloudflare_access',
    });
    ws.close(4009, cfDecision.code || 'Cloudflare Access required');
    return;
  }
  const ticketAuth = authorizeWs._consumeWsAuthTicket(req, url);
  const ownerCookieAuth = S._microsoftOwnerRuntime
    ? await S._microsoftOwnerRuntime.authenticateRequest(req, url)
    : null;
  let auth;
  if (ticketAuth?._ownerTicket) {
    if (ownerCookieAuth?.failureStatus === 503) {
      ws.close(4009, 'owner_auth_unavailable');
      return;
    }
    const ticketDecision = S._microsoftOwnerServer.validateOwnerWebSocketTicket(
      ticketAuth._ownerTicket,
      ownerCookieAuth,
      S.requestOrigin(req),
      Date.now(),
    );
    if (!ticketDecision.ok) {
      ws.close(ownerCookieAuth?.failureStatus === 503 ? 4009 : 4001,
        ticketDecision.code);
      return;
    }
    const integrity = S._microsoftOwnerRuntime.verifyBrowserRequest(req, ticketDecision.auth, { websocket: true });
    if (!integrity.ok) {
      ws.close(4003, integrity.code || 'Owner origin not allowed');
      return;
    }
    auth = ticketDecision.auth;
  } else if (ownerCookieAuth || ticketAuth?.principal?.kind === 'owner') {
    ws.close(ownerCookieAuth?.failureStatus === 503 ? 4009 : 4001, 'Owner ticket required');
    return;
  } else {
    auth = ticketAuth || await authorizeWs._authContextForRequest(req, url);
  }
  if (!auth.isLoopback) {
    const locked = S.authRateLimiter.isIpLocked(S.requestClientIp(reqSnapshot));
    if (!locked.ok && !auth.authenticated) {
      authorizeWs._auditAuthDecision({
        req: reqSnapshot,
        auth,
        rule: { scope: 'read', mutation: false },
        decision: { ok: false, status: 429, ...locked },
        wsType: 'handshake',
        action: 'ws_ip_lock',
      });
      ws.close(4008, locked.code || 'Rate limited');
      return;
    }
    if (!locked.ok && auth.authenticated) S.authRateLimiter.recordAuthSuccess(S.requestClientIp(reqSnapshot));
  }

  if (!auth.authenticated) {
    const decision = { ok: false, status: 401, code: auth.source || 'unauthorized' };
    if (S.shouldRecordIpAuthFailure(auth, decision)) S.authRateLimiter.recordAuthFailure(S.requestClientIp(reqSnapshot));
    authorizeWs._auditAuthDecision({
      req: reqSnapshot,
      auth,
      rule: { scope: 'read', mutation: false },
      decision,
      wsType: 'handshake',
      action: 'ws_handshake',
    });
    ws.close(4001, authorizeWs._normalizeAuthFailureSource(auth.source || 'unauthorized') || 'unauthorized');
    return;
  }
  if (!auth.isLoopback) S.authRateLimiter.recordAuthSuccess(S.requestClientIp(reqSnapshot));
  const originDecision = S.authorizeRequestOrigin(req, { mutation: true }, {
    allowedOrigins: await authorizeWs._allowedOriginsForAuth(auth),
  });
  if (!originDecision.ok) {
    authorizeWs._auditAuthDecision({
      req: reqSnapshot,
      auth,
      rule: { scope: 'read', mutation: true },
      decision: { ok: false, status: 403, code: originDecision.code || 'origin_not_allowed' },
      wsType: 'handshake',
      action: 'ws_origin',
    });
    ws.close(4003, originDecision.code || 'Origin not allowed');
    return;
  }

  if (!ticketAuth && auth.source === 'device-token' && auth.authenticated === true && auth.isLoopback === false) {
    S.wsDeviceCredentialProof.captureDeviceCredentialProofFromRequest(auth, req, url, { getAuthToken: authorizeWs.getAuthToken, getCookie: authorizeWs.getCookie });
  }

  ws.auth = auth; if (S.ownerAskOutbox && typeof S.ownerAskOutbox.sendTo === 'function') S.ownerAskOutbox.sendTo(ws); // The immediate owner-ask snapshot, now POST-auth; one line to hold this frozen handler net-zero. sendTo re-checks ws.auth, so only an authenticated peer-control socket is written.
  ws._ctmRequest = reqSnapshot;
  ws._ctmOwnerHandshakeVerified = auth.principal?.kind === 'owner';
  if (ws._ctmOwnerHandshakeVerified
    && !await S._microsoftOwnerRuntime.attachSocket(ws, auth)) {
    const failure = S._microsoftOwnerRuntime.socketFailure(ws);
    ws.close(failure.status >= 500 ? 4009 : 4001, failure.code);
    return;
  }
  ws.isAlive = true;
  ws._missedPongs = 0;
  ws.connectedAt = new Date().toISOString();
  ws.connectedAtMs = Date.now();
  ws.lastClientHealthBeatAt = ws.connectedAtMs;
  // The only per-socket view state is ws.viewing/ws.focused --
  // sessionPaint.initVisible sets ws.viewing directly (Option
  // B: sessions this client is actually LOOKING at, the fast-frame path).
  S.sessionPaint.initVisible(ws);
  ws.focused = '';
  if (S._lifecycleConfig.visibilityFailsafe) {
    const graceUntil = ws.connectedAtMs + S._lifecycleConfig.parkVisibilityGraceMs;
    for (const session of recordLifecycle._liveLifecycleSessions()) {
      if (!S._lifecycleVisibilityObserved.has(session.id)) {
        S._lifecycleVisibilityGrace.set(session.id, graceUntil);
      }
    }
  }
  // Per-connection ID so settings broadcasts can skip the originator. The
  // browser echoes this in X-CTM-Client-Id when calling PUT /api/settings,
  // and we filter it out of broadcastUiPrefs to prevent self-echo.
  ws.clientId = crypto.randomUUID();
  ws.socketGeneration = S._nextSocketGeneration++; ownerPresenceRuntime.noteSocketConnect(ws); // One appended expression keeps this frozen handler net-zero; only an owner-door socket (classifyDoor) creates a surface, keyed on this clientId.
  ws.terminalProtocolCompatible = false;
  ws.terminalProtocolReason = 'client-epoch-missing';
  // Ctx for lib/ws-router.js dispatchWs(), built once per connection.
  // ws: socket state extracted handlers read/write. send: _wsSend bound to
  // ws.auth/socketGeneration omitted — unused by this slice; the
  // latter is always `ws.socketGeneration`, never a bare closure var.
  // getSession/requireSession: server-state.js accessor, threaded
  // through ctx so dispatched WS handlers stop reaching into the raw
  // `sessions` Map directly — see lib/ws/misc.js for the first rewire.
  const _wsCtx = {
    ws,
    send: (payload, options) => wsOutbound._wsSend(ws, payload, options),
    getSession: S.getSession,
    requireSession: S.requireSession,
    sessionPaint: S.sessionPaint,
  };
  ws._ctmWsCtx = _wsCtx; // Lets _impliedView run the real gained-view path for this socket
  apiDiagnostics.sendServerHello(ws, 'connect');
  recordLifecycle._sendLifecyclePressureStatus(ws);
  createHost._kickPendingAutoResumeDeferred('client-connect');
  setImmediate(() => {
    recordLifecycle._prewarmLifecycleCandidatesOnConnect(broadcastAnalysis._lifecycleClientKind(ws, {})).catch(error => {
      console.warn(`[lifecycle] connect prewarm failed: ${error.message}`);
    });
  });
  ws.on('pong', () => { ws.isAlive = true; ws._missedPongs = 0; });

  const _handleWsRequestError = (error) => {
    console.error('[ws] uncaught request error:', error?.stack || error);
    const requestMessage = error?.ctmRequestMessage || {};
    if (requestMessage.type === 'memda-message') {
      const session = S.sessions.get(String(requestMessage.id || ''));
      const clientMessageId = String(requestMessage.clientMessageId || requestMessage.client_message_id || '');
      if (session && clientMessageId) {
        const runtimeInput = recordRuntime._runtimeInputBaseForSession(session.id, session, {
          inputId: `memda:${clientMessageId}`, source: requestMessage.source || 'composer',
          text: requestMessage.text || '', action: 'memda-message', appendUserInputEvent: false,
        });
        Promise.resolve(recordRuntime._recordRuntimeInputResultForSession(
          session.id, session, runtimeInput, 'rejected', 'internal_error',
        )).catch(recordError => {
          wsOutbound.recordSessionDiagnostic(session.id, 'memda-submission-internal-error-record-failed', {
            clientMessageId, error: String(recordError?.message || recordError || '').slice(0, 240),
          });
        });
        readStored._sendMemdaSubmissionStatus(ws, session.id, clientMessageId, 'failed', {
          reason: 'internal_error', message: 'CTM could not process this prompt. Your prompt is available to retry.', retryable: true,
          source: requestMessage.source || 'composer',
        });
        return;
      }
    }
    terminalTail._sendWsJsonBounded(ws, {
      type: 'request-error',
      id: String(requestMessage.id || ''),
      clientMessageId: String(requestMessage.clientMessageId || requestMessage.client_message_id || ''),
      code: error?.code === 'CTM_MAIN_DB_REQUEST_FORBIDDEN'
        ? 'main_db_request_forbidden'
        : 'internal_error',
    });
    if (error?.code === 'CTM_MAIN_DB_REQUEST_FORBIDDEN') {
      try { S._attributedClose(ws, { code: 1011, reason: 'request boundary violation', initiator: 'request-boundary', sessionId: String(requestMessage.id || ''), clientId: ws?.clientId }); } catch {}
    }
  };
  // Three call sites inside this switch read
  // memda runtime-work state synchronously — 'attach' (handleAttach),
  // 'subscribe', and 'memda-history-request' (handleMemdaHistoryRequest)
  // — all via runtimeWorkRegistry.snapshot/summary(sessionId, {hydrate: true}) (the
  // default). RuntimeWorkRegistry._sessionMap lazily hydrates ONCE per session from
  // this.db.listRuntimeTasks(...) (lib/runtime-work-registry.js) — a synchronous main-DB `.all()`
  // — the very first time a session's runtime-work state is read. When that first read lands
  // inside runInRequestZone({method:'WS', pathname:'/ws/message'}) below, the request-zone guard
  // (correctly) throws CTM_MAIN_DB_REQUEST_FORBIDDEN, which _hydrateSession swallows and logs as
  // "[runtime-work] hydrate failed: Main DB all is forbidden in request zone: WS /ws/message" — so
  // the tab gets the empty/fallback work-state instead of the real one.
  // lib/runtime-work-registry.js is out of scope here (owned elsewhere) and exposes no
  // off-thread/read-pool hydrate path, so per the sanctioned alternative ("precompute it
  // outside the request zone"), pre-hydrate the session's cache OUTSIDE the zone below — a
  // pure no-op once every memda session has hydrated once (RuntimeWorkRegistry.sessions is an
  // in-memory Map after the first hit, so this is a cheap `.has()` check on every later message).
  // 'subscribe' is retired
  // -- 'view' (handleView -> _viewGainId, lib/ws/lifecycle.js) is its replacement and does the
  // exact same synchronous _runtimeWorkSnapshotForSession(id) read for a memda session, so it
  // takes the place of 'subscribe' here.
  const RUNTIME_WORK_WS_PREWARM_TYPES = new Set(['attach', 'view', 'memda-history-request']);
  // Pure: takes explicit predicates so the gating decision unit-tests without server.js's module
  // state (mirrored verbatim in tests/ws-runtime-work-prewarm.test.js).
  function _runtimeWorkPrewarmTarget(msg, { isMemdaSession, isRuntimeWorkWarm } = {}) {
    if (!msg || !RUNTIME_WORK_WS_PREWARM_TYPES.has(msg.type)) return null;
    // 'view' carries no msg.id (it declares a set via msg.ids/msg.activeId) -- msg.activeId is
    // the newly-focused session, the one the synchronous _viewGainId work-state send makes visible
    // to the user first, so it is the prewarm target for this type.
    const sessionId = String(msg.id || (msg.type === 'view' ? msg.activeId : '') || '').trim();
    if (!sessionId) return null;
    if (typeof isRuntimeWorkWarm === 'function' && isRuntimeWorkWarm(sessionId)) return null;
    if (typeof isMemdaSession === 'function' && !isMemdaSession(sessionId)) return null;
    return sessionId;
  }
  // Async, off-main by default (falls back to the exact prior sync
  // snapshot(sessionId, {hydrate:true}) call internally -- see
  // RuntimeWorkRegistry.hydrateSessionAsync). Still called BEFORE runInRequestZone at the
  // call site below and awaited there, so the same-turn guarantee (hydration
  // completes before the request-zone-guarded handler runs) is unchanged.
  async function _prewarmRuntimeWorkForWsMessage(msg) {
    try {
      const sessionId = _runtimeWorkPrewarmTarget(msg, {
        isMemdaSession: (id) => S.sessions.get(id)?.type === 'memda',
        isRuntimeWorkWarm: (id) => S.runtimeWorkRegistry.sessions instanceof Map && S.runtimeWorkRegistry.sessions.has(id),
      });
      if (!sessionId) return;
      await S.runtimeWorkRegistry.hydrateSessionAsync(sessionId);
    } catch (e) {
      console.warn(`[runtime-work] ws prewarm failed: ${e.message}`);
    }
  }
  const _wsMessageHandler = S._perfTracker.wrap('ws:message', async (raw) => {
    const wsReceivedAt = Date.now();
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type === 'input') msg._typingWsReceivedAt = wsReceivedAt;
    if (msg.type === 'submit-prompt') msg._wsReceivedAt = wsReceivedAt;
    // Mark +
    // gate move earlier, synchronously, pre-await, so a same-tick client-info/attach race can't
    // drop a compatible attach as terminal-protocol-incompatible (the "viewer B" flake).
    if (msg.type === 'client-info') handleClient._applyClientBuildCompatibility(ws, msg);
    if (msg.type === 'create') console.log(`[create-ingress] id=${String(msg.id || '-').slice(0, 8)} machine=${String(msg.machine || '-').slice(0, 160)} gen=${ws.socketGeneration} proto=${ws.terminalProtocolCompatible === true ? 1 : 0}`); // Before the gate, so a missing line = never arrived
    if (S._TERMINAL_PROTOCOL_MESSAGES.has(msg.type) && !handleClient._requireCompatibleTerminalProtocol(ws, msg.type, msg)) return;
    // The causal trace wraps every WS message EXCEPT `input` frames.
    // `input` is the typing-latency path (keystroke -> PTY write) and must
    // stay byte-identical to its pre-trace shape -- AsyncLocalStorage.run adds
    // measurable overhead per call, and this path runs on every keystroke.
    // See tests/causal-boundary-registration.test.js for the source-contract pin.
    const dispatchWsMessage = async () => {
      await _prewarmRuntimeWorkForWsMessage(msg);
      return S._mainDbCensus.runInRequestZone({
        method: 'WS',
        pathname: '/ws/message',
      }, async () => {
        // The session this message names rides along so a rate refusal can record it.
        const authorization = authorizeWs._authorizeWsMessage(ws, msg.type, String(msg.id || msg.sessionId || ''));
        const authorized = authorization && typeof authorization.then === 'function'
          ? await authorization
          : authorization;
        if (!authorized) return;
        // Any authorized message is direct evidence of a reachable client. Kept separate from
        // lastClientHealthBeatAt on purpose: the beat participates in visibility-expiry semantics
        // (resolveClientVisibilityRecord's contradiction check) where "fresh beat" specifically means
        // ping/ack traffic — folding all messages in there would expire every parked record whose tab
        // still emits diagnostics. This clock exists only to veto the client-unresponsive fence.
        ws.lastClientMessageAt = wsReceivedAt;
        // The legacy switch is gone (all WS types now live in
        // lib/ws/*.js, registered via registerWsHandlers). wsRouter.dispatchWs is
        // the ONLY dispatch — an unrecognized msg.type is simply dropped, same as
        // falling through the old switch with no matching case.
        if (ws.auth?.principal?.kind === 'owner') {
          await S._microsoftOwnerRuntime.runAction(
            ws.auth,
            { wsType: msg.type },
            (fresh) => {
              ws.auth = fresh;
              return S.wsRouter.dispatchWs(_wsCtx, msg);
            },
          );
        } else {
          await S.wsRouter.dispatchWs(_wsCtx, msg);
        }
        return;
      });
    };
    return msg.type === 'input' ? dispatchWsMessage() : S.runWsMessageWithTrace(msg, dispatchWsMessage);
  });
  ws.on('message', (raw) => {
    Promise.resolve(_wsMessageHandler(raw)).catch((error) => {
      if (ws.auth?.principal?.kind === 'owner' && S._microsoftOwnerServer) {
        S._microsoftOwnerServer.sendWsFailure(ws, error);
        return;
      }
      _handleWsRequestError(error);
    });
  });

  ws.on('close', () => {
    const disconnectedAt = Date.now(); ownerPresenceRuntime.noteSocketDisconnect(ws); // One appended expression keeps this frozen handler net-zero; the surface is kept (model GRACE_MS = 30 s) so a fast reconnect on the same clientId never reads as gone.
    // A grace-close timer armed against THIS socket must not
    // fire later against a dead/replaced `ws` -- the socket is already gone, so a close here
    // would be a no-op at best (shouldCloseStaleClient reads readyState) but a leaked timer
    // reference is exactly what .unref() elsewhere in this file exists to avoid accumulating.
    if (ws._staleClientReloadTimer) { clearTimeout(ws._staleClientReloadTimer); ws._staleClientReloadTimer = null; }
    for (const [bootstrapSessionId] of ws._terminalBootstrapGates || []) {
      imageDelivery._clearTerminalBootstrapGate(ws, bootstrapSessionId);
    }
    // A closed socket must not linger in the restore-window verdict's
    // per-id retention -- it can never receive the later wake-ready.
    S._restoreWindowVerdict.dropAwaitingSocket(ws);
    S._attachmentReconcilers.evictClient(ws.clientId); // One reconciler per (client, session)
    // A closed socket must not fire a queued trailing-floor
    // keyframe-req into a stale worker post.
    wsOutbound._clearKeyframeFloorTimers(ws);
    // Detach from all sessions
    for (const [id, session] of S.sessions) {
      // Name this departure's cause -- the socket closed.
      wsOutbound._notifyStateSyncClientDetached(id, ws, { source: 'socket-close' });
      // Restored metadata-only/deferred sessions can enter the registry before
      // any terminal client list has been materialized. A browser disconnect
      // must not turn that valid state into a process-wide uncaught exception.
      const clients = Array.isArray(session.clients) ? session.clients : [];
      session.clients = clients.filter(c => c !== ws);
      if (session._authorityVerdictAcks instanceof Map) session._authorityVerdictAcks.delete(ws.clientId); // Retainer prune
      if (!session.clients.some(client => client?.readyState === 1)) {
        session._lastClientDisconnectAt = disconnectedAt;
        // The closing socket was the last live reader of this session's history --
        // close its catch-up episode (if any) so a session parked with no viewers stops
        // occupying the map.
        resolveMemda._resetMemdaHistoryCatchUpEpisode(id);
      }
      // Width arbitration: drop this viewer + re-elect primary if it was driving,
      // then re-broadcast roles so a remaining sole viewer is promoted to primary.
      const wasViewer = !!S._viewerDimensions(ws, id);
      if (session._primaryWs === ws) session._primaryWs = null;
      // A disconnect while a grace-deferred revoke is pending for this ws must
      // not leave a stray timer around -- _handoffGeometryFocusAfterDeparture below performs its
      // own immediate revoke (disconnect always revokes synchronously, grace never applies to
      // it), so just drop the pending grace bookkeeping; the ownsFocus/ownsLease guards in
      // _revokeTerminalGeometryOwnerNow already make a late-firing timer idempotent even without
      // this, but clearing it here avoids the leaked timer and a misleading diagnostic later.
      {
        executeGeometry._cancelGeometryRevokeGrace(id, ws.clientId, 'cancelled-disconnect');
      }
      if (wasViewer && !executeGeometry._handoffGeometryFocusAfterDeparture(session, id, ws, 'disconnect')) {
        S._viewerArbitration(session, id);
        executeGeometry._broadcastViewerRoles(session, id);
      }
      imageDelivery._flowOnViewerChange(session, id, ws);
    }
    S._stateSyncClientLedger.clearClient(ws.clientId || '', ws.socketGeneration || 0);
    S._visibleRevisionWatchdog.detachClient(ws.clientId || '', ws.socketGeneration || 0);
    // Clean up stream subscriptions
    if (ws._streamSubscriptions) {
      for (const unsub of ws._streamSubscriptions.values()) unsub();
      ws._streamSubscriptions.clear();
    }
    terminalTail._cleanupTerminalTailForWs(ws);
    // This client's viewed sessions are gone now — recompute the per-viewer set for
    // the worker. readyState !== 1 already excludes this socket from _viewersForSession, so
    // ws.viewing going stale below is harmless for that computation.
    try {
      const hadViewing = !!(ws.viewing && ws.viewing.size);
      if (S._lifecycleConfig.visibilityFailsafe) {
        const graceUntil = disconnectedAt + S._lifecycleConfig.parkVisibilityGraceMs;
        for (const id of ws.viewing || []) {
          const existing = Number(S._lifecycleVisibilityGrace.get(id) || 0);
          S._lifecycleVisibilityGrace.set(id, Math.max(existing, graceUntil));
        }
      }
      S.sessionPaint.clearVisible(ws);
      ws.focused = '';
      if (hadViewing) stateSync._pushViewingToWorker();
    } catch {}
  });
});

// --- Queue Engine Integration ---
S.QUEUE_IMAGE_REF_RECORD_ENABLED = process.env.CTM_QUEUE_IMAGE_REF_RECORD !== '0';
S._queueSessionImageRefRecorder = S.createQueueSessionImageRefRecorder({
  record: payload => S.dbModule.recordSessionImageRefs(payload),
  notify: (sessionId, result) => {
    if (Array.isArray(result && result.links) && result.links.length) {
      notifyConversation._notifySessionImageRefsUpdated(sessionId, 'queue-image-ref-recorded');
    }
  },
});

S._memdaReadinessHistory = new Map();

// --- Shadow Approver Engine + Headless Approval Detection + approval-recovery quintet ---
// Moved to
// server/approvals.js (strangler-fig, behavior unchanged; consolidation of the 5
// recovery paths is a SEPARATE, later work item -- this is a pure move). See that
// module's header comment for exactly what stayed here (broadcastToSession and other
// generic session/runtime-broadcast utilities -- not approval domain, just physically
// colocated) and why. Deps wired here because this is the point in server.js where
// every approval-domain dependency is already initialized; three genuinely late-bound
// consts (_promptIntentCache, _BROADCAST_BUILD_SLICE_MS, _serverStartedAt) are passed
// as getters rather than values -- see server/approvals.js's own TDZ note.
{ const __split_t = require('../approvals'); S.createApprovals = __split_t.createApprovals; }
// The ONE store-backed lane event router, installed on the shared state here and read
// by BOTH ask sites — the Codex escalation through the `laneEventRouter` dep below, and the Claude park
// directly (server/parts/30-wait-state.js `_parkHookApproval` reads `S._laneEventRouter`). One router,
// one event channel; the db module is resolved late, so install order inside the boot is not a hazard.
S._laneEventRouter = laneApprovals.installLaneEventRouter(S);
S._approvals = S.createApprovals({
  crypto,
  approvalAgent: S.approvalAgent,
  dbModule: S.dbModule,
  sessions: S.sessions,
  getSession: S.getSession,
  scheduleWaitEvaluation: (session, reason) => S._statusBindings.scheduleWaitEvaluation(session, reason),
  isStartupMaintenanceQuiet: checkpointWal._isStartupMaintenanceQuiet,
  detachOwnerMutation: pdbOwner._detachOwnerMutation,
  approvalObsBatcher: S._approvalObsBatcher,
  recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic, recordSessionDiagnosticUncoalesced: wsOutbound._recordSessionDiagnosticUncoalesced,
  runtimeApprovals: S.runtimeApprovals,
  publishApprovalAttention: S.publishApprovalAttention,
  clearDeliveryBlockedAttention: S._clearDeliveryBlockedAttention,
  approvalAttentionFrame: S._approvalAttentionFrame,
  broadcastToSession: terminalTail.broadcastToSession,
  memdaClient: S.memdaClient,
  readRequestControlOffThread: scheduleRecent._readRequestControlOffThread,
  isMemdaPermissionTurnLive: S.isMemdaPermissionTurnLive,
  closeMemdaPermissionsForClosedRun: S.closeMemdaPermissionsForClosedRun,
  resolveMemdaApprovalLifecycle: S.resolveMemdaApprovalLifecycle,
  runtimeWorkRegistry: S.runtimeWorkRegistry,
  completeRuntimeTurnRecord: S.completeRuntimeTurnRecord,
  reconcileTerminalMemdaRuntimeApprovalMirrorsLib: S.reconcileTerminalMemdaRuntimeApprovalMirrors,
  buildPermissionBridgeDoctor: S.buildPermissionBridgeDoctor,
  broadcastRuntimeWorkState: terminalTail._broadcastRuntimeWorkState,
  wsSend: wsOutbound._wsSend,
  markMeaningfulActivity: broadcastAnalysis._markMeaningfulActivity,
  mobileNotifications: S.mobileNotifications,
  dispatchMobileNotification: dispatchMobile.dispatchMobileNotification,
  approvalProviders: S.approvalProviders,
  approvalAdmission: S.approvalAdmission,
  approvalDrift: S.approvalDrift,
  approvalRescueDispatch: S.approvalRescueDispatch,
  promptIntent: S.promptIntent,
  getPromptIntentCache: () => S._promptIntentCache,
  startPromptIntentClassification: waitState._startPromptIntentClassification,
  promptIntentEnabled: waitState._promptIntentEnabled,
  recoveredPromptRescueEnabled: S.RECOVERED_PROMPT_RESCUE_ENABLED,
  recoveredPromptLiveSources: S.RECOVERED_PROMPT_LIVE_SOURCES,
  recoveredPromptRescueService: S._recoveredPromptRescueService,
  recoveredPromptCurrentTuple: remoteTerminal._recoveredPromptCurrentTuple,
  isLiveTerminalSession: remoteTerminal._isLiveTerminalSession,
  stripAnsi: terminalTail.stripAnsi,
  selectionCardFpForSession: markServer._selectionCardFpForSession,
  evaluateWaitState: S.evaluateWaitState,
  resolveApprovalSessionProvider: S.resolveApprovalSessionProvider,
  providerIdForSession: markServer._providerIdForSession,
  markServerSessionTurnClosed: markServer._markServerSessionTurnClosed,
  markTerminalLifecycleChanged: cachedSnapshot._markTerminalLifecycleChanged,
  deriveApprovalBannerLabel: waitState._deriveApprovalBannerLabel,
  clearServerWaitingForInput: completeRestore._clearServerWaitingForInput,
  waitStateSet: waitState._waitStateSet,
  headlessWorker: S.headlessWorker,
  underTransientLoadSurge: scheduleRecent._underTransientLoadSurge,
  buildSlicedPayloads: S.buildSlicedPayloads,
  getBroadcastBuildSliceMs: () => S._BROADCAST_BUILD_SLICE_MS,
  perfTracker: S._perfTracker,
  standupLiveStatusForSession: markServer._standupLiveStatusForSession,
  loadScrollbackTail: cachedSnapshot._loadScrollbackTail,
  forEachAsyncSliced: S.forEachAsyncSliced,
  generateSessionSummaryWithMemdaProvider: completeRestore.generateSessionSummaryWithMemdaProvider,
  getServerStartedAt: () => S._serverStartedAt,
  // The Codex escalation's deciders — the owner click's own resolver (init/06) and
  // the single program-event writer a `lane.approval` row goes through. That writer is now the
  // ONE router installed on the shared state just above, so the Codex escalation and the Claude park
  // write through the same object. The program router OBJECT (lib/program/events.js#createEventRouter)
  // exposes no `enqueue`, so this is the store-backed enqueue the program doors use
  // (lib/program/program-ops.js#enqueueLaneMessage): db.js's programStoreMutate, or the db-owner action
  // in its place — one writer, never a second event channel.
  humanApprovalResolver: S._humanApprovalResolver,
  laneEventRouter: () => S._laneEventRouter,
});
S._getAutoApprovalBuffer = S._approvals.getAutoApprovalBuffer;
S._recordApprovalAdmissionTelemetry = S._approvals.recordApprovalAdmissionTelemetry;
S._recordApprovalObservation = S._approvals.recordApprovalObservation;
S._handleApprovalDetection = S._approvals.handleApprovalDetection;
S._handleApprovalRescueMiss = S._approvals.handleApprovalRescueMiss;
S._promptFingerprint = S._approvals.promptFingerprint;
S._approvalProviderForSession = S._approvals.approvalProviderForSession;
S.checkAutoApproval = S._approvals.checkAutoApproval;
S.cleanAutoApprovalBuffer = S._approvals.cleanAutoApprovalBuffer;
S._dispatchToVtermWorker = S._approvals.dispatchToVtermWorker;
S._captureRawPty = S._approvals.captureRawPty;
S._approvalOutputHasHint = S._approvals.approvalOutputHasHint;
S._broadcastApproverState = S._approvals.broadcastApproverState;
S._approverState = S._approvals.approverState;
S._settleShadowRuntimeApproval = S._approvals.settleShadowRuntimeApproval;
S._clearManualApprovalReview = S._approvals.clearManualApprovalReview;
S._recordApprovalDrift = S._approvals.recordApprovalDrift;
S._escalateUnresolvedApprovalToPending = S._approvals.escalateUnresolvedApprovalToPending;
S._reconcileOrphanedMemdaPermissions = S._approvals.reconcileOrphanedMemdaPermissions;
S._reconcileTerminalMemdaRuntimeApprovalMirrors = S._approvals.reconcileTerminalMemdaRuntimeApprovalMirrors;
S._aiRescueStuckPermissionWaits = S._approvals.aiRescueStuckPermissionWaits;
S._runApproverWatchdogSweep = S._approvals.runApproverWatchdogSweep;
S._buildPermissionBridgeDoctorWithRuntimeEvidence = S._approvals.buildPermissionBridgeDoctorWithRuntimeEvidence;
S._memdaPermissionExpiryPushEnabled = S._approvals.memdaPermissionExpiryPushEnabled;
S._memdaClearOnCloseEnabled = S._approvals.memdaClearOnCloseEnabled;
S._clearMemdaParkedPermissions = S._approvals.clearMemdaParkedPermissions;
S.autoApprovalBuffers = S._approvals.autoApprovalBuffers;
{ const __split_t = S._approvals; S.approverDebugRings = __split_t.approverDebugRings; S._pushDebugSnapshot = __split_t.pushDebugSnapshot; }
S.APPROVER_DEBUG_RING_SIZE = S._approvals.APPROVER_DEBUG_RING_SIZE;
S.APPROVER_WATCHDOG_INTERVAL_MS = S._approvals.APPROVER_WATCHDOG_INTERVAL_MS;
S.AI_STUCK_PERMISSION_SCAN_MS = S._approvals.AI_STUCK_PERMISSION_SCAN_MS;
S.APPROVER_POST_COOLDOWN_MS = S._approvals.APPROVER_POST_COOLDOWN_MS;
try {
  S.statusHooks._bus.on('statechange', (ev) => {
    const session = S.sessions.get(ev?.sessionId);
    if (session && ev?.newState === 'busy' && ev?.oldState !== 'busy'
      && !(S.MEMDA_ACTIVITY_RECENCY_ENABLED && session.type === 'memda')) {
      broadcastAnalysis._markMeaningfulActivity(session, 'running-transition', Date.now());
      recordLifecycle._recordLifecycleWakeBusy(session, Date.now());
    }
    if (session && ['idle', 'waiting_input'].includes(ev?.newState)) {
      recordLifecycle._recordLifecycleWakePromptReady(session, Date.now());
      try { void remoteTerminal._autoDriveBlockedSubmissions(ev.sessionId, 'statechange'); } catch (err) {
        wsOutbound.recordSessionDiagnostic(ev.sessionId, 'queue-autosend-trigger-error', {
          trigger: 'statechange', error: err && err.message ? err.message : String(err || ''),
        });
      }
    }
    if (session && ev?.newState && ev.newState !== 'busy') {
      cachedSnapshot._markTerminalLifecycleChanged(session, `status-bus:${ev.newState}`);
    }
    // No mobile push here: every waiting_input path dispatches its own (approvals.js, checkIdleNotify).
  });
} catch {}


S.MEMDA_GEN_RECONCILE_ENABLED = process.env.CTM_MEMDA_GEN_RECONCILE !== '0';

S._memdaWorkHeartbeatTimer = S._perfTracker.namedInterval('timer:memda-work-heartbeat', () => {
  // The in-memory
  // presence sweep rides this EXISTING 30 s unref'd tick — no new timer is created, and it runs
  // before the reconcile gate below so the sweep is never skipped by that switch.
  ownerPresenceRuntime.sweepLocal();
  // The presence KEEPALIVE rides the same existing 30 s tick — one whole-set
  // frame per admitted CONTROL leg per KEEPALIVE_MS (the module sends nothing when CTM_OWNER_PRESENCE
  // is off, so a disabled lane costs one boolean read per tick).
  ownerPresenceLink.tick();
  // The guaranteed deferred-push re-check — a 2 min window that has
  // elapsed on a quiet machine is flushed here, not only on the next idle-prober pass. Fire-and-
  // forget: idleNotify.flushDeferredPushes() never returns a rejected promise into this tick.
  idleNotify.flushDeferredPushes();
  if (!S.MEMDA_GEN_RECONCILE_ENABLED) return;
  const now = Date.now();
  for (const [sessionId, session] of S.sessions) {
    if (session?.type !== 'memda') continue;
    const deadline = Number(session._memdaWorkHeartbeatUntil || 0);
    if (!deadline || deadline < now) continue;
    const snapshot = terminalTail._runtimeWorkSnapshotForSession(sessionId, { hydrate: false });
    const running = Number(snapshot?.counts?.running || 0) > 0;
    if (!S.shouldBroadcastMemdaHeartbeat({
      running,
      deadline: session._memdaWorkHeartbeatUntil,
      now,
    })) continue;
    terminalTail._broadcastRuntimeWorkState(sessionId, 'heartbeat', {
      persist: false,
      hydrate: false,
      preserveHeartbeatDeadline: true,
    });
  }
}, MEMDA_WORK_HEARTBEAT_MS);
if (typeof S._memdaWorkHeartbeatTimer.unref === 'function') S._memdaWorkHeartbeatTimer.unref();

// Track the last-logged reconcile failure message so a persistent failure
// (e.g. a dispatch-lane regression) logs once per distinct error, not once per
// 15s tick forever. The telemetry counter still fires on every occurrence so
// the failure rate is still observable even while the console log is quiet.
// The running-flag + last-failure-message state and the tick body
// (recovery paths 1 and 2) now live in server/approvals.js; this interval just
// arms the tick at the same cadence as before.
S._memdaPermissionReconcileTimer = S._perfTracker.namedInterval('timer:memda-permission-reconcile', async () => {
  await S._approvals.runMemdaPermissionReconcileTick({
    reconcileForwardingMemdaPermissions: S.reconcileForwardingMemdaPermissions,
    track: (event, props) => S.telemetry.track(event, props),
  });
}, Math.max(5_000, Number(process.env.CTM_MEMDA_PERMISSION_RECONCILE_MS || 15_000)));
if (typeof S._memdaPermissionReconcileTimer.unref === 'function') S._memdaPermissionReconcileTimer.unref();

// --- Headless terminal worker message handler (approval detection) ---
// Handles two message types from the worker thread:
//   1. 'approval-alert': Real-time detection from direct PTY feeds (fast path).
//      Fires the instant a prompt renders, bypassing all throttle/cooldown gates.
//   2. 'feed-result': Throttled recheck results (safety-net fallback).
//      Catches prompts missed by the fast path (e.g. multi-chunk rendering).
//


S._perfTracker.namedInterval('timer:ai-stuck-permission', () => {
  S._aiRescueStuckPermissionWaits().catch(() => {});
}, S.AI_STUCK_PERMISSION_SCAN_MS).unref?.();

// Count and throttle frame fan-out drops; report each delivery's first drop separately.
S._stateSyncFrameDropThrottle = S.createDropThrottle({ threshold: 20, throttleMs: 30000 });
S._stateSyncFrameDropFirstSeen = S.createFirstOccurrenceTracker({ cap: 2048 });

// Name the gate. The frame relay is
// the ONE site in the main process that sees every keyframe and every delta of every session, so it
// is where a mouse-tracking flip minted by the mirror can be compared against what the out-of-band
// `tui-mode` channel believes. Records only; repairs nothing.
S._mouseModeFlips = S.createMouseModeFlipTracker();

// Headless-worker diagnostic types relayed to recordSessionDiagnostic
// verbatim below. Frozen -- adding a type here is the allowlist, not a new branch.
S.RELAYED_HEADLESS_DIAGNOSTIC_TYPES = new Set([
  'scrollback-archive-blank-burst',
  'scrollback-archive-clear-unavailable',
  'mirror-alt-enter-covered-rows',
  'mirror-mode-change', // probe: parser-level private-mode timeline (lib/mirror-mode-probe.js)
]);