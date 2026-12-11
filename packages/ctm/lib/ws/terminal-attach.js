'use strict';

const crypto = require('node:crypto');

const {
  approvalResolveResultIsTerminal,
  publicApprovalResolveBody,
} = require('../runtime-approval-resolve-contract');

// The terminal attach/activation/reconnect/resize cluster out of server.js's
// monolithic `_wsMessageHandler` switch, split out the same way as the sibling
// state-sync cluster. Owns: 'create', 'wake-resync', 'attach', 'terminal-bootstrap',
// 'terminal-bootstrap-ack',
// 'restore-applied', 'approval-resolve', 'resize', 'reflow', 'reconcile',
// 'flow', 'secondary-snapshot-retry', 'detach', 'subscribe-terminal-tail',
// 'unsubscribe-terminal-tail', 'unsubscribe-stream'.
//
// Most are one-line delegates to a top-level server.js function taking
// (socket, msg) — same dispatch-only pattern as lib/ws/lifecycle.js's
// 'kill': the handler itself STAYS in server.js, only the dispatch mapping
// moves here. 'wake-resync', 'restore-applied', 'approval-resolve', 'subscribe-terminal-tail',
// 'unsubscribe-terminal-tail', 'unsubscribe-stream' are verbatim-moved case
// bodies: every top-level server.js dependency threaded through configure()
// by its original name, `sessions.get(x)` -> `ctx.getSession(x)`, every
// socket reference rewritten to `ctx.ws` inline.

const { registerWsHandlers } = require('../ws-router');
// the remote-create
// seam. Required here (not injected through configure()) so server.js needs no edit for the
// branch; its production dependencies are resolved LAZILY inside the module, so loading this file
// still never touches db.js.
const remoteMachineCreate = require('../remote-machine-create');
// the local create path notes a short in-flight lease so a restart guard
// (GET /api/instance/update-gate, POST /api/restart/ctm) can see a create that has no session row.
const { noteCreateIntent } = require('../create-intent-lease');
// the live-plane relay seam.
// Loading this file installs lib/remote-machine-link.js's pre-dispatch hook (lib/ws-router.js),
// which diverts any message naming a MIRROR session to the box and returns false — leaving the
// local path byte-identical — for every other session. Installed here, at boot, because this file
// is where the remote-create branch already lives; the hook is inert until a mirror session
// exists, so no server.js edit is needed for it.
const remoteMachineLink = require('../remote-machine-link');
remoteMachineLink.installIntercept();

let _deps = null;

// the owner
// INPUT hook for the approval answer. Resolved LAZILY and tolerantly — a harness that loads this
// module with a stub `require` simply gets no presence capture (delivery is unchanged).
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

// the raw-socket
// ATTRIBUTION + session-links ledger seam for 'create'. Resolved LAZILY and TOLERANTLY, exactly like
// _presence() above — a harness that loads this module with a stub `require` gets no attribution, and
// the create itself is byte-for-byte unchanged either way. Loading this module must never pull the
// resolver (or db.js) in on its own.
let _peerProcessModule;
function _peerProcess() {
  if (_peerProcessModule === undefined) {
    try {
      _peerProcessModule = require('../peer-process');
    } catch {
      _peerProcessModule = null; // expected: a stub-require harness cannot resolve the attribution module
    }
  }
  return _peerProcessModule;
}

/**
 * The new session's id, from whichever shape the create path returned: `handleCreatePrepared` returns
 * the live session object (lib/session-create/prepared.js:178,510), so `id` is the authoritative word;
 * `msg.id` is the same id when the client supplied one (lib/session-create/prepared.js:155) and is the
 * fallback for a shape this extractor does not know. '' means "no target to name", never a guess.
 */
function _createdSessionId(result, msg) {
  const fromResult = result && (result.id || result.sessionId || (result.session && result.session.id));
  const id = fromResult || (msg && msg.id) || '';
  return id ? String(id) : '';
}

/** Record ONE `spawn`/`ws_create` link for a create that produced a session. S2's ledger fact, not a
 * gate: passive, never awaited by the frame, never throwing into the WS path, and INERT for every
 * socket does not attribute (a browser Origin, a non-loopback door — the check is here as well as
 * inside the writer so the common case allocates nothing).
 */
function _noteCreatedLink(ctx, msg, result) {
  try {
    const peer = _peerProcess();
    if (!peer || typeof peer.recordLinkForSocket !== 'function') return;
    // Named `sock`, not `ws`: the extracted handlers never bind the connection-closure identifier as
    // a local (tests/ws-router-parity.test.js scans lib/ws/*.js source for a bare `ws`), so the
    // socket is read off `ctx` and handed to the writer as the wire field `ws:`.
    const sock = ctx && ctx.ws;
    const request = (sock && sock._ctmRequest) || null;
    if (!peer.isAttributableWs(sock, request)) return;
    const targetSessionId = _createdSessionId(result, msg);
    if (!targetSessionId) return;
    Promise.resolve(peer.recordLinkForSocket({
      ws: sock, req: request, targetSessionId, kind: 'spawn', via: 'ws_create', machineId: peer.machineId(),
    })).catch((error) => {
      // REPORT: the ledger is best effort — a link that cannot be written is visible and never
      // touches the create's own flow (lib/peer-process.js#recordLinkForSocket makes the same call).
      console.warn(`[session-links] ws_create link failed: ${String((error && error.message) || error).slice(0, 200)}`);
    });
  } catch (error) {
    // REPORT: as above — attribution is a recorded fact, never a precondition of the create
    console.warn(`[session-links] ws_create attribution failed: ${String((error && error.message) || error).slice(0, 200)}`);
  }
}

function configure({
  handleCreatePrepared,
  CTM_WAKE_MANIFEST_ENABLED,
  _subscribeStateSyncClient,
  _scheduleWakeManifest,
  handleAttach,
  handleSessionInventory,
  handleTerminalBootstrap,
  handleTerminalBootstrapAck,
  headlessWorker,
  _runtimeApprovalExecutor,
  _approvalAttentionFrame,
  _clearApprovalAttentionForRequest,
  handleResize,
  handleReflow,
  handleReconcile,
  handleFlow,
  handleSecondarySnapshotRetry,
  handleDetach,
  _subscribeTerminalTail,
  _unsubscribeTerminalTail,
  _ensureCodexThreadLinkOffThread,
  remoteCreateDeps,
  // the process error sink, for the one REPORT path this module owns (a bundle session-record
  // failure must be visible without ever failing a create).
  errorSink = null,
} = {}) {
  _deps = {
    errorSink,
    handleCreatePrepared,
    CTM_WAKE_MANIFEST_ENABLED,
    _subscribeStateSyncClient,
    _scheduleWakeManifest,
    handleAttach,
    handleSessionInventory,
    handleTerminalBootstrap,
    handleTerminalBootstrapAck,
    headlessWorker,
    _runtimeApprovalExecutor,
    _approvalAttentionFrame,
    _clearApprovalAttentionForRequest,
    handleResize,
    handleReflow,
    handleReconcile,
    handleFlow,
    handleSecondarySnapshotRetry,
    handleDetach,
    _subscribeTerminalTail,
    _unsubscribeTerminalTail,
    _ensureCodexThreadLinkOffThread,
    remoteCreateDeps: remoteCreateDeps && typeof remoteCreateDeps === 'object' ? remoteCreateDeps : null,
  };
  // hand the hub's
  // session-diagnostics reporter to the relay, so a relayed frame a hub viewer did not get is
  // recorded as `relay-frame-undelivered` through the SAME sink every other hub diagnostic uses
  // (server.js already passes `remoteCreateDeps: { recordSessionDiagnostic }` here — no server.js edit).
  remoteMachineLink.setDiagnosticsSink(remoteCreateDeps && typeof remoteCreateDeps.recordSessionDiagnostic === 'function' ? remoteCreateDeps.recordSessionDiagnostic : null);
}

function handleWakeResync(ctx, msg) {
  if (!_deps.CTM_WAKE_MANIFEST_ENABLED) return;
  ctx.ws.lastClientHealthBeatAt = Date.now();
  // Auto-attach on wake-resync: a client waking up around
  // its active session IS asking to receive that session's output going forward, and
  // isSubscribed() is fail-closed — see tests/create-subscribe-race.test.js.
  const wakeActiveId = String(msg.activeSessionId || '');
  const wakeActive = wakeActiveId ? ctx.getSession(wakeActiveId) : null;
  if (wakeActive) {
    ctx.ws.focused = wakeActiveId;
    _deps._subscribeStateSyncClient(ctx.ws, wakeActiveId, 'wake-resync');
    // Frame fan-out iterates session.clients (planFrameFanout call site), so the
    // subscription alone is not enough for the manifest keyframe to be deliverable.
    if (Array.isArray(wakeActive.clients) && !wakeActive.clients.includes(ctx.ws)) {
      wakeActive.clients.push(ctx.ws);
    }
  }
  _deps._scheduleWakeManifest(ctx.ws, msg);
}

function handleRestoreApplied(ctx, msg) {
  if (msg.id) {
    // a secondary-push ack releases this socket's budget entry for the session so the next
    // push isn't held back by the "unacked" branch until the 5 s timeout. Keyed by the
    // connection's socket (per-recipient, dies with the connection), never a global map.
    if (String(msg.restoreSource) === 'secondary-push' && ctx.ws._secondaryPushLedger?.get(msg.id)) {
      ctx.ws._secondaryPushLedger.get(msg.id).ackedAt = Date.now();
    }
    _deps.headlessWorker.postMessage({
      type: 'restore-applied',
      sessionId: msg.id,
      clientRestoreSeq: Number(msg.clientRestoreSeq || 0),
      restoreSource: String(msg.restoreSource || ''),
      clientId: ctx.ws.clientId || '',
      socketGeneration: Number(ctx.ws.socketGeneration || 0),
    });
  }
}

function handleApprovalResolve(ctx, msg) {
  _presence()?.noteSocketInput(ctx.ws); // ((a)): answering an approval is owner input
  const dec = String(msg.decision || '').trim().toLowerCase();
  const approvalId = String(msg.approvalId || msg.approval_id || '').trim();
  _deps._runtimeApprovalExecutor.execute({
    sessionId: msg.id,
    approvalId,
    decision: dec,
    source: 'desktop-web',
  }).then((result) => {
    let attention = _deps._approvalAttentionFrame(msg.id);
    if (approvalResolveResultIsTerminal(result)) {
      attention = _deps._clearApprovalAttentionForRequest(
        msg.id, approvalId, `ws-resolve:${result.state}`,
      );
    }
    if (ctx.ws.readyState !== 1) return;
    ctx.send(JSON.stringify({
      type: 'approval-resolution-result', id: msg.id, approvalId,
      ...publicApprovalResolveBody(result, approvalId, attention.seq),
    }));
  }).catch((error) => {
    if (ctx.ws.readyState !== 1) return;
    ctx.send(JSON.stringify({
      type: 'approval-resolution-result', id: msg.id, approvalId,
      ...publicApprovalResolveBody({
        ok: false,
        state: 'unverified',
        error: String(error?.message || 'approval_resolution_failed').slice(0, 120),
      }, approvalId, _deps._approvalAttentionFrame(msg.id).seq),
    }));
  });
}

function handleSubscribeTerminalTail(ctx, msg) {
  // `screen: true` opts this socket into the styled viewport field on each frame;
  // anything else keeps today's payload byte-for-byte.
  _deps._subscribeTerminalTail(ctx.ws, msg.sessionId || msg.id, { screen: msg.screen === true });
}

function handleUnsubscribeTerminalTail(ctx, msg) {
  _deps._unsubscribeTerminalTail(ctx.ws, msg.sessionId || msg.id);
}

async function handleUnsubscribeStream(ctx, msg) {
  if (!msg.sessionId || !ctx.ws._streamSubscriptions) return;
  let agentId = msg.sessionId;
  if (ctx.ws._streamSubscriptionsByCtm?.has(msg.sessionId)) {
    agentId = ctx.ws._streamSubscriptionsByCtm.get(msg.sessionId);
  } else {
    const _streamSession2 = ctx.getSession(msg.sessionId);
    if (_streamSession2 && _streamSession2._claudeSessionId) agentId = _streamSession2._claudeSessionId;
    else {
      const codexLink = await _deps._ensureCodexThreadLinkOffThread(msg.sessionId, 'stream-unsubscribe');
      if (codexLink?.agentSessionId) agentId = codexLink.agentSessionId;
    }
  }
  const unsub = ctx.ws._streamSubscriptions.get(agentId);
  if (unsub) { unsub(); ctx.ws._streamSubscriptions.delete(agentId); }
  if (ctx.ws._streamSubscriptionsByCtm) ctx.ws._streamSubscriptionsByCtm.delete(msg.sessionId);
}

// public create ingress boundary. An authenticated create
// frame is an execution REQUEST: `_authorizeWsMessageValidated` gates who may
// create and what they may mutate, never the provenance of an individual
// property, so these server-only launch controls must be refused HERE, before
// handleCreatePrepared reserves a generation, prepares a plan or spawns.
//
// Presence of an OWN property is the test — a null/false value is still a
// supplied internal control, not an omission. This is a deliberate, reviewed
// closed set, never blanket underscore stripping: real public Memda resume
// legitimately sends `_skipProjectConfig: true`
// (public/js/core/session-commands.js), which stays forwarded untouched, and
// no public sender emits any name below.
const PUBLIC_CREATE_INTERNAL_CONTROLS = Object.freeze([
  '_isRestore',
  '_launchModelOverride',
  '_launchEffortOverride',
  '_launchLeadRoute',
  '_leadModelTransition',
  '_preparedLaunchPlan',
  '_ptyStartupAttempt',
]);

function publicCreateInternalControlPresent(msg) {
  if (!msg || typeof msg !== 'object') return false;
  for (const key of PUBLIC_CREATE_INTERNAL_CONTROLS) {
    if (Object.prototype.hasOwnProperty.call(msg, key)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// the BOX side of
// "which hub created this session".
//
// A create that arrives over a PEER-AUTHENTICATED WebSocket (an authenticated hub forwarding a
// session) is recorded in the box's bundle store as `sessions/<id>.json` BEFORE the provider process
// spawns, so can resolve the hub's bundle at spawn time. The identity is the
// AUTHENTICATED principal (`ctx.ws.auth.peerInstanceId`, the same value lib/api/agent-bundles.js
// reads as `req.ctmAuth.peerInstanceId`) — never a header, never a body field, which is what makes
// the record unforgeable by whoever sends the frame.
// ---------------------------------------------------------------------------------------------

/** The authenticated peer id on this connection, or '' — a loopback/browser create has none. */
function peerInstanceIdOf(ctx) {
  // Read through `ctx.` like every other connection access in lib/ws/*.js (tests/ws-router-parity
  // .test.js forbids a bare connection-closure identifier, and a local here would be one).
  const peerAuth = ctx && ctx.ws && ctx.ws.auth;
  return String((peerAuth && (peerAuth.peerInstanceId || peerAuth.peer_instance_id)) || '').trim();
}

/** Record `sessions/<id>.json` for a hub-forwarded create. Returns the session id it recorded, or
 * null when this create did not come from an authenticated peer.
 * A record failure REPORTS and continues — the create is never failed, delayed past its
 * spawn, or otherwise changed by bundle bookkeeping.
 * The id: `lib/session-create/prepared.js` uses `msg.id || crypto.randomUUID()` as the session id on
 * the row it writes, so when the frame carries no id this stamps the SAME randomUUID onto `msg`
 * before the create path runs — the recorded id is then the id the session actually gets, never a
 * second guess. (The hub always forwards the allowlisted `id`; this branch covers a direct peer
 * caller that does not.)
 * @returns {Promise<string|null>}
 */
async function recordHubCreatedSession(ctx, msg, deps = {}) {
  const hubPeerId = peerInstanceIdOf(ctx);
  if (!hubPeerId) return null; // a local (browser/loopback) create records nothing
  if (!msg || typeof msg !== 'object') return null;
  if (!msg.id) msg.id = crypto.randomUUID();
  const sessionId = String(msg.id);
  try {
    const store = deps.store || require('../agent-bundle/store');
    const dataDir = deps.dataDir || require('../data-dir').getDataDir();
    // The hub's CURRENT pointer when it has pushed one; `resolveSpawnBundle` re-reads it at spawn
    // anyway, so a null (no push yet) is a fine create-time value.
    const treeHash = await store.currentHubTree(dataDir, hubPeerId);
    await store.recordSessionHub(dataDir, sessionId, hubPeerId, treeHash);
    return sessionId;
  } catch (error) {
    // REPORT: bundle bookkeeping must never fail or change a create — the session spawns without a
    // bundle, which is the same outcome as a hub that had never pushed.
    const detail = String((error && error.message) || error || 'agent_bundle_session_record_failed').slice(0, 200);
    if (deps.errorSink && typeof deps.errorSink.report === 'function') {
      deps.errorSink.report('terminal-attach:agent-bundle-session-record', Object.assign(
        new Error(detail),
        { code: 'agent_bundle_session_record_failed' },
      ));
    } else {
      console.warn(`[agent-bundle] session record failed for ${String(sessionId).slice(0, 12)}: ${detail}`);
    }
    return null;
  }
}

// Registered handler for the public 'create' type. On refusal it returns
// without forwarding, so no reservation/preparation/spawn happens even on a
// closed socket; an open socket gets exactly one bounded frame that names
// neither the refused field nor any supplied value (values can be
// credential-shaped). Internal server callers (deferred restore, startup
// restore, crash recovery, delegated workers, source recovery) call
// handleCreatePrepared/handleCreate directly, outside this dispatcher, and keep
// their own Symbols/WeakMaps/attempt records.
async function handleCreate(ctx, msg) {
  if (publicCreateInternalControlPresent(msg)) {
    if (ctx.ws && ctx.ws.readyState === 1) {
      ctx.send(JSON.stringify({
        type: 'error',
        code: 'create_internal_control_refused',
        message: 'Session creation contains an internal launch control.',
      }));
    }
    return;
  }
  // a create naming a REGISTERED REMOTE machine is forwarded to that box instead of
  // being prepared here. The check is BEFORE the local plan, so nothing local (generation,
  // prepared plan, PTY) is ever created for it; `machine` absent or naming THIS instance's minted
  // id falls through to the unchanged local path (the local deny list above is untouched
  // and is never widened for forwarded frames).
  if (remoteMachineCreate.isRemoteMachineTarget(msg, _deps.remoteCreateDeps || {})) {
    return remoteMachineCreate.forwardRemoteCreate(ctx, msg, _deps.remoteCreateDeps || {});
  }
  // the create is about to run HERE, so note the intent on THIS machine's lease —
  // a restart in the next two minutes would abort it. Deliberately AFTER the forward branch above:
  // a forwarded create is noted by the box that runs it, never by the hub that passed it on.
  noteCreateIntent('WS create', ctx);
  // a create that arrived from an AUTHENTICATED PEER is recorded BEFORE the
  // provider process spawns, so can resolve this hub's bundle at spawn time. A local create
  // (no peer principal) records nothing, and the record can never fail the create.
  await recordHubCreatedSession(ctx, msg, _deps);
  return _deps.handleCreatePrepared(ctx.ws, msg);
}

function register() {
  registerWsHandlers('terminal-attach', {
    // the dispatch wrapper OWNS the ledger note — handleCreate's own body is
    // untouched, and the note runs after it returns, so it sees the create's outcome (a refusal
    // returns null and still resolves to no target id) and can never delay or alter the frame. The
    // call is fire-and-forget: `_noteCreatedLink` never returns a promise the frame waits on.
    'create': async (ctx, msg) => {
      const result = await handleCreate(ctx, msg);
      _noteCreatedLink(ctx, msg, result);
      return result;
    },
    'wake-resync': async (ctx, msg) => handleWakeResync(ctx, msg),
    'attach': async (ctx, msg) => _deps.handleAttach(ctx.ws, msg),
    // ctx rides along so the fan-out can offer each row to the relay pre-dispatch
    // hooks before the hub answers it itself.
    'session-inventory': async (ctx, msg) => _deps.handleSessionInventory(ctx.ws, msg, ctx),
    'terminal-bootstrap': async (ctx, msg) => _deps.handleTerminalBootstrap(ctx.ws, msg),
    'terminal-bootstrap-ack': async (ctx, msg) => _deps.handleTerminalBootstrapAck(ctx.ws, msg),
    'restore-applied': async (ctx, msg) => handleRestoreApplied(ctx, msg),
    'approval-resolve': async (ctx, msg) => handleApprovalResolve(ctx, msg),
    'resize': async (ctx, msg) => _deps.handleResize(ctx.ws, msg),
    'reflow': async (ctx, msg) => _deps.handleReflow(ctx.ws, msg),
    'reconcile': async (ctx, msg) => _deps.handleReconcile(ctx.ws, msg),
    'flow': async (ctx, msg) => _deps.handleFlow(ctx.ws, msg),
    'secondary-snapshot-retry': async (ctx, msg) => _deps.handleSecondarySnapshotRetry(ctx.ws, msg),
    'detach': async (ctx, msg) => _deps.handleDetach(ctx.ws, msg),
    'subscribe-terminal-tail': async (ctx, msg) => handleSubscribeTerminalTail(ctx, msg),
    'unsubscribe-terminal-tail': async (ctx, msg) => handleUnsubscribeTerminalTail(ctx, msg),
    'unsubscribe-stream': async (ctx, msg) => handleUnsubscribeStream(ctx, msg),
  });
}

module.exports = {
  configure,
  register,
  // the box-side record of which hub created a session (and the authenticated-peer read it
  // is keyed on), exported so the store/hub integration tests can drive it directly.
  peerInstanceIdOf,
  recordHubCreatedSession,
  // Exported for the enforcement test (tests/create-forward-allowlist.test.js): the LIVE
  // deny list and the LIVE allowlist, so the test can never drift from either constant.
  PUBLIC_CREATE_INTERNAL_CONTROLS,
  REMOTE_CREATE_FORWARD_ALLOWLIST: remoteMachineCreate.REMOTE_CREATE_FORWARD_ALLOWLIST,
  filterRemoteCreateForward: remoteMachineCreate.filterRemoteCreateForward,
};
