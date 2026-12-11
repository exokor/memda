const S = require('../state');
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const scheduleRecent = require('./17-schedule-recent');
const psmartRouting = require('./18-smart-routing');
const stateSync = require('./27-state-sync');
const terminalTail = require('./28-terminal-tail');
const sessionPayload = require('./44-session-payload');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const RESUME_PROMPT_LATENCY_RING_LIMIT = 500;
const THREADPOOL_DIAG_MIN_INTERVAL_MS = 55_000;

// the peer diet's ONE
// policy module -- the session-less frame types a hub peer link consumes, and the predicate _wsSend
// asks below. It sits BELOW the generated part header on purpose: the splitter rebuilds the header
// block above (tools/split-file/rewrite-ops.js `headerFor`), so a require placed in it would be lost.
const { peerLinkDropsFrame } = require('../../lib/peer-link-frame-policy');
// the session-list env splice. A sliced
// `_wsSend` in a test sandbox has no such binding and takes the ordinary path (typeof guard).
const _parityListStream = require('../../lib/broadcast-serialize');
// the `agent-silent-after-input` /
// `agent-silent-resolved` pair. Placed below the generated part header, like the peer-policy
// require above — the splitter rebuilds that header block and would drop a require inside it.
const { createAgentSilenceTracker } = require('../../lib/agent-silence');


// Missing/corrupt certification data degrades like every other optional perf-summary input.
function _readPerfCertificationLedger() {
  try {
    return JSON.parse(fs.readFileSync(S.PERF_CERTIFICATION_LEDGER_PATH, 'utf8'));
  } catch { return {}; } // expected: missing/corrupt ledger surfaces as empty, not a 500
}
function _reportWorkerIpc(kind, error, sessionId = '') {
  S.errorSink.report(`worker-ipc:${kind}`, error, sessionId ? { sessionId } : {});
}

// --- Shadow suppression during boot + shutdown --------------------------------
// The shadow-pg layer mirrors every op to Postgres on the main event loop; at
// 100% sample that firehose starves the db-owner-worker RPCs and drags restart
// out to 30s+. Shed ALL shadow work for the boot window (until restore settles)
// and the shutdown/restart teardown — primary (source of truth) still commits,
// only secondary mirroring pauses. Steady-state parity is untouched. No-op in
// `sqlite` mode (there is no shadow backend / the direct taps are disabled).
function _setShadowSuppressed(on, reason) {
  if (!S._shadowActive) return; // no-op in plain sqlite mode (nothing to suppress)
  try {
    const { changed } = require('@memda/shared/storage').setShadowSuppressed(on, reason);
    if (changed) console.log(`[storage] shadow mirroring ${on ? 'SUPPRESSED' : 'RESUMED'} (${reason})`);
  } catch { /* suppression is best-effort; never break boot/shutdown */ }
}
function _resumeShadowAfterBoot(reason) {
  if (!S._shadowBootResumed) {
    S._shadowBootResumed = true;
    _setShadowSuppressed(false, reason || 'boot-complete');
  }
  // Repairs are deliberately coupled to the end of the serving/restore window,
  // not DB-owner startup. runBootRepairs is a non-cooperative maintenance job;
  // dispatching it before listener/media/restore work lets a timed-out request
  // keep occupying the single DB-owner worker long after the caller gives up.
  // The shadow safety timer may fire before a listener binds, so it must not be
  // allowed to reintroduce pre-listen repairs. A later restore-settled call will
  // pass this guard even when shadow mirroring was already resumed.
  if (S._hasBootListenerBound) void runCtm._startBootRepairsAfterServing(reason);
  if (S._hasBootListenerBound) {
    void S.scheduleClaudeHookPruneAtBoot({ port: S.PORT, isPrimary: S.isPrimaryInstance({ configDir: S.CONFIG_DIR }), claudeSettingsPath: path.join(os.homedir(), '.claude', 'settings.json'), codexConfigPath: path.join(os.homedir(), '.codex', 'config.toml'), refresh: () => S._agentAutoUpdate.refreshHooks(), report: S.errorSink.report });
    void S.scheduleManagedSkillsRefreshAtBoot({ isPrimary: S.isPrimaryInstance({ configDir: S.CONFIG_DIR }), broadcast: () => sessionPayload.broadcastDataChanged('managed-skills', 'changed'), report: S.errorSink.report, isMcpConfigured: S._codexInstallDeps().isMcpConfigured })
      // the latch resolves
      // once the plugin lane has settled, so this is the first moment a session's missing --plugin-dir
      // means anything. One bare /reload-plugins per stale live local lead Claude session, queued as a
      // program.relay row the drain delivers when the session is idle; a rejected sweep is REPORTED
      // (never thrown at boot) and CTM never writes to the PTY itself.
      .then(() => {
        const reload = require('../../lib/ctm-plugin-session-reload');
        return reload.sweepLiveSessionReloads(reload.productionDeps(S, { runtimeAdapterFor: require('./14-record-runtime')._runtimeAdapterForSession }));
      })
      .catch((error) => S.errorSink.report('ctm-plugin-session-reload', error));
    // one event-driven sweep per boot — never a timer. The box's own session table is the truth for "does this session still exist"; a read, never a write.
    // the same sweep is also told which trees LIVE processes still hold, so a
    // session that was spawned onto a tree the hub has since moved off keeps its skills directory.
    void S.agentBundleGc.scheduleCollectGarbage(require('../../lib/data-dir').getDataDir(), { sessionExists: (ctmSessionId) => !!S.dbModule.getSessionIdentity(ctmSessionId), liveTreeHexes: stateSync._liveAgentBundleTreeHexes, report: (error) => S.errorSink.report('agent-bundle-gc', error) });
    void S.agentBundleCodexInstall.scheduleCodexInstallForAllHubsAtBoot(require('../../lib/data-dir').getDataDir(), S._codexInstallDeps()); // a box converges on boot, not only on the next manifest PUT
    S._agentAutoUpdate.start();
  }
}
// (delivery-path reset): the quarantine/awaiting-keyframe registry
// (lib/state-sync/frame-projection-recovery.js) is deleted -- a throwing projection now just
// skips that one frame for that one client (see the 'frame' fan-out below). This formatter is
// the one pure piece of that module still needed, for the rate-limited diagnostic row.
function projectionFailureDiagnostic(input = {}) {
  return {
    clientId: String(input.clientId || ''),
    socketGeneration: Number(input.socketGeneration || 0),
    sessionId: String(input.sessionId || ''),
    protocol: Number(input.protocol || 0),
    seq: Number(input.seq || 0),
    surfaceId: String(input.surface?.id || ''),
    surfaceEpoch: Number(input.surface?.epoch || 0),
    rows: Number(input.surface?.rows || 0),
    cols: Number(input.surface?.cols || 0),
    cursorRow: Number(input.cursor?.row || 0),
    cursorCol: Number(input.cursor?.col || 0),
    code: String(input.error?.code || 'invalid_frame'),
  };
}
// the ONE read of the verdict for anything the client is told about host pressure
// (activation acks, reconnect manifests, the deadline-cause diagnostic). Never a second sampler.
function _activationPressureSummary() { return S.activationPressureSummary(S._loadPressure.getStatus()); }
function _noteTypingInteraction(event) {
  const result = S._typingInteractionTraces.note(event);
  if (result && S._visibleRevisionWatchdogEnabled) {
    S._visibleRevisionWatchdog.note({
      ...event,
      sessionId: event.sessionId || result?.sessionId || '',
      clientId: event.clientId || result?.clientId || '',
      socketGeneration: event.socketGeneration ?? result?.socketGeneration ?? 0,
      agentType: event.agentType || result?.agentType || 'unknown',
    });
  }
  return result;
}

function _codexInputTraceContext() {
  const pressure = S._loadPressure.getStatus();
  const checkpointRunning = Number(S._walCheckpointMetrics?.attempts || 0)
    > Number(S._walCheckpointMetrics?.completed || 0) + Number(S._walCheckpointMetrics?.failed || 0);
  return {
    hostPressure: Number(pressure.hostPressure || 0),
    shedding: pressure.shedding === true,
    analysisPhase: S.analysisRunning ? 'running' : 'idle',
    checkpointPhase: checkpointRunning ? 'running' : 'idle',
  };
}
function _pruneStaleGridThrottleState(now) {
  if (S._staleGridThrottleState.size <= 500) return;
  for (const [key, entry] of S._staleGridThrottleState) {
    if (now - (Number(entry.lastServedAt) || 0) > S._STALE_GRID_THROTTLE_STATE_TTL_MS) S._staleGridThrottleState.delete(key);
  }
}
// Applies the circuit breaker for a coerced (stale) grid request from `ws` on `sessionId`.
// Returns true when the caller should proceed to serve this round, false when it should skip
// (the identical stale ask is still inside its backoff window). `ackedSeq` is read from the
// existing state-sync client ledger — the same "has this client processed anything since we
// last answered it" signal ack-stall-autoheal already relies on — so a client that resumes
// acking immediately drops the throttle (no penalty for healthy clients).
function _admitStaleGridServe(sessionId, ws, cols, rows) {
  const clientId = String(ws?.clientId || '');
  const key = `${sessionId}:${clientId}`;
  const now = Date.now();
  const rawAckedSeq = ws?._workerAckedSeqBySession?.get(sessionId);
  if (rawAckedSeq === undefined) {
    // Unknown ⇒ fail open. Never withhold a snapshot because this socket has not yet reported
    // an ack for this session -- that includes a brand-new delivery.
    return true;
  }
  const ackedSeq = Number(rawAckedSeq || 0);
  const result = S.decideStaleGridThrottle({
    now, ackedSeq, cols, rows, prior: S._staleGridThrottleState.get(key) || null,
  });
  S._staleGridThrottleState.set(key, result.next);
  _pruneStaleGridThrottleState(now);
  if (result.shouldLogThrottle) {
    recordSessionDiagnostic(sessionId, 'snapshot-request-throttled', {
      requestedCols: cols || 0, requestedRows: rows || 0, clientId: clientId.slice(0, 12),
    });
  }
  if (result.emitWedged) {
    recordSessionDiagnostic(sessionId, 'client-grid-mismatch-wedged', {
      requestedCols: cols || 0, requestedRows: rows || 0, clientId: clientId.slice(0, 12),
      consecutiveUnacked: result.next.consecutiveUnacked,
    });
    console.warn(`[state-sync] client-grid-mismatch-wedged session=${String(sessionId).slice(0, 8)} client=${clientId.slice(0, 12)} cols=${cols} rows=${rows} unacked=${result.next.consecutiveUnacked}`);
  }
  return result.action === 'serve';
}

// the client-visibility
// transport, its contradiction/expiry resolver (lib/client-visibility.js, deleted) and the
// CTM_VISIBILITY_* flags are gone. view is the only visibility input; the server infers nothing.

function _ensureSessionOutputGapWatchdog(session, sessionId) {
  if (!S._typingInteractionTelemetryEnabled || !session) return null;
  const hasLiveSubscriber = (session.clients || []).some(client =>
    client?.readyState === 1 && pdbOwner.isSubscribed(client, sessionId)
  );
  if (!hasLiveSubscriber) {
    session._outputGapWatchdog?.noteFrameDelivered();
    return null;
  }
  if (session._outputGapWatchdog) return session._outputGapWatchdog;
  session._outputGapWatchdog = S.createOutputGapWatchdog({
    thresholdMs: 1000,
    report({ gapMs, bytes }) {
      if (!S.sessions.has(sessionId)) return;
      const liveClients = (session.clients || []).filter(client => client?.readyState === 1).length;
      if (!liveClients) return;
      session._forceReleaseOutputHolds?.('output-gap-watchdog');
      console.warn(`[output-gap] session=${String(sessionId).slice(0, 8)} gapMs=${gapMs} bytes=${bytes} clients=${liveClients} rawAt=${Number(session._lastRawPtyOutputAt || 0)} frameAt=${Number(session._lastFrameWsOutputAt || 0)}`);
    },
  });
  return session._outputGapWatchdog;
}

// The payload's length as handed to the socket: a string is measured in UTF-8 bytes, a Buffer by
// its own length. Anything else (an object payload admittedWsSend is about to encode) is NOT
// re-serialized here -- that stringify is the very hot path this instrumentation prices, and
// duplicating it would perturb what it measures.
function _wsOutboundBytes(payload) {
  if (typeof payload === 'string') return Buffer.byteLength(payload);
  if (Buffer.isBuffer(payload)) return payload.length;
  return 0;
}

// the link buckets the byLink counter ships with. `browser` is the DEFAULT — a socket
// that declared no peer role ("browser = no peerLink"); a hub→box dial declares
// `x-ctm-peer-link: control|viewer` and lands in its own bucket. Adds
// `browser-mobile` for the other half of "no peerLink": the phone, so its bytes stop hiding inside
// the desktop tabs' bucket (the whole point of live proof on a real box needs the two apart).
const WS_OUTBOUND_LINKS = Object.freeze(['browser', 'browser-mobile', 'peer-control', 'peer-viewer']);

// a full `sessions` frame is a
// SEED/repair (a solicited reply to `list`), the restore variant, or an ordinary broadcast. That
// vocabulary is fixed and spelled INLINE in the two functions below (never as a new top-level
// binding): both are sliced out of this file and driven bare by their tests, so they must stay pure
// over their arguments -- and the store -- like the link/counter logic beside them. Anything outside
// the three names lands in `other`.

// the counter key for one socket. Peer links are the hub's own sockets on the box, so
// their bytes are the tunnel's cost; everything else is a browser tab (or a relay stand-in).
// a non-peer socket that declared `surface: 'mobile'` in its client-info frame
// (public/m/app.js; lib/client-build-info.js `sanitizeClientInfo` keeps the field, so
// 38-handle-client.js lands it on ws.clientBuild) is the PHONE, and gets its own bucket -- so the
// phone's hourly bytes can be read apart from the desktop tabs' on a live box.
// PURE over `ws`: sliced out of this file and driven bare by tests/ws-outbound-counters.test.js, so
// it may not read a module binding (WS_OUTBOUND_LINKS included).
function _wsOutboundLinkKey(ws) {
  const peerLink = ws && (ws.peerLink === 'control' || ws.peerLink === 'viewer') ? ws.peerLink : '';
  if (peerLink) return `peer-${peerLink}`;
  return ws && ws.clientBuild && ws.clientBuild.surface === 'mobile' ? 'browser-mobile' : 'browser';
}

// one SENT payload's bytes into the counters. Pure over `store` (every other binding is
// its own argument), so tests/ws-outbound-counters.test.js slices it out of this file and drives the
// real function directly. Returns the key the bytes landed under ('other' once the type cap is full).
// `link` is optional: a caller that has no socket to attribute (the frame fan-out in
// server/init/09.js today) lands under the default `browser` bucket rather than growing byLink.
// adds the optional 6th `cause`: only a `sessions` frame carries one ('list-reply' from
// handleList, 'restore' from the restore broadcast), and it is counted into sessionsFull as well.
function _recordWsOutbound(store, type, trafficClass, bytes, link, cause) {
  if (!store || !(store.byType instanceof Map)) return null;
  const typeCap = 64;
  const size = Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0;
  const namedType = String(type == null ? '' : type).slice(0, 64) || 'unknown';
  let key = namedType;
  if (key !== 'other' && !store.byType.has(key)) {
    let named = 0;
    for (const existing of store.byType.keys()) if (existing !== 'other') named += 1;
    if (named >= typeCap) key = 'other';
  }
  let record = store.byType.get(key);
  if (!record) {
    record = { messages: 0, bytes: 0, maxBytes: 0 };
    store.byType.set(key, record);
  }
  record.messages += 1;
  record.bytes += size;
  if (size > record.maxBytes) record.maxBytes = size;
  const bucket = store.byClass ? store.byClass[trafficClass] : null;
  if (bucket) {
    bucket.messages += 1;
    bucket.bytes += size;
  }
  // the same bytes again, keyed by LINK. Created on first use so the counter works on a
  // store literal that predates this field (server/init/02.js) and a test store assembled by hand.
  const linkKey = WS_OUTBOUND_LINKS.includes(link) ? link : 'browser';
  if (!store.byLink || typeof store.byLink !== 'object') store.byLink = {};
  const byLink = store.byLink[linkKey] || (store.byLink[linkKey] = { messages: 0, bytes: 0 });
  byLink.messages += 1;
  byLink.bytes += size;
  // a full `sessions` frame is counted a third time, by cause × link, so the bench can
  // tell the hub's solicited reply from the box's own broadcast on the same links. Keyed on the
  // NAMED type (not the capped `key`): 'sessions' overflowing the type cap must not silently drop
  // out of this counter. Both levels are created on first use, like byLink above.
  if (namedType === 'sessions') {
    // The fixed cause vocabulary: a missing/empty cause IS the broadcast fan-out (the firehose this
    // counter exists to price), 'list-reply'/'restore' name themselves, and a declared-but-unknown
    // string collapses into one bounded `other` bucket.
    const declared = String(cause == null ? '' : cause);
    const causeKey = declared === 'list-reply' || declared === 'restore' ? declared
      : (declared === 'broadcast' || declared === '' ? 'broadcast' : 'other');
    if (!store.sessionsFull || typeof store.sessionsFull !== 'object') store.sessionsFull = {};
    const byCause = store.sessionsFull[causeKey] || (store.sessionsFull[causeKey] = {});
    const counter = byCause[linkKey] || (byCause[linkKey] = { messages: 0, bytes: 0 });
    counter.messages += 1;
    counter.bytes += size;
  }
  return key;
}

// one peer-diet drop, counted by the type the frame would have carried. The counter
// lives on the same store as byLink/byType (created on first use, so a store literal that predates
// this field -- server/init/02.js -- and a hand-assembled test store both work) and it reuses
// _recordWsOutbound's 64-named-types cap: a frame type is a fixed vocabulary, but an unknown or
// malformed one must never grow this object without bound. Returns the key the drop landed under.
function _recordPeerDietDrop(store, type) {
  if (!store || typeof store !== 'object') return null;
  if (!store.peerDiet || typeof store.peerDiet !== 'object') store.peerDiet = {};
  let key = String(type == null ? '' : type).slice(0, 64) || 'unknown';
  if (key !== 'other' && !Object.prototype.hasOwnProperty.call(store.peerDiet, key)) {
    let named = 0;
    for (const existing of Object.keys(store.peerDiet)) if (existing !== 'other') named += 1;
    if (named >= 64) key = 'other';
  }
  store.peerDiet[key] = (Number(store.peerDiet[key]) || 0) + 1;
  return key;
}

// the diagnostics view -- byClass verbatim, byLink zero-seeded over the declared link
// buckets (`WS_OUTBOUND_LINKS`, four since), byType as the top 16 by bytes.
// adds peerDiet: the per-type count of frames the peer diet stopped at the choke point (absent,
// never zero-seeded: its keys are types, not a declared vocabulary). Adds sessionsFull:
// the same zero-seeded link view, once per full-list cause, so a consumer diffs it without
// discovering keys.
function _wsOutboundDiagnostics(store) {
  const byType = Array.from(store.byType, ([type, record]) => ({
    type, messages: record.messages, bytes: record.bytes, maxBytes: record.maxBytes,
  })).sort((a, b) => (b.bytes - a.bytes) || (b.messages - a.messages)).slice(0, 16);
  const linkRecords = store.byLink && typeof store.byLink === 'object' ? store.byLink : {};
  const linkView = records => Object.fromEntries(WS_OUTBOUND_LINKS.map(name => [name, {
    messages: Number(records?.[name]?.messages) || 0,
    bytes: Number(records?.[name]?.bytes) || 0,
  }]));
  const sessionsFullRecords = store.sessionsFull && typeof store.sessionsFull === 'object' ? store.sessionsFull : {};
  return {
    sinceMs: Math.max(0, Date.now() - Number(store.startedAt || 0)),
    byClass: Object.fromEntries(Object.entries(store.byClass).map(([name, record]) => [
      name, { messages: record.messages, bytes: record.bytes },
    ])),
    // a fixed-key view over the declared links (counters, not a table), so a consumer diffs it
    // without having to know which links existed in the window.
    byLink: linkView(linkRecords),
    // every cause in the fixed vocabulary is present for every link, zero or not -- and the
    // object is rebuilt (never aliased to the store's), so a caller cannot mutate the counters.
    sessionsFull: Object.fromEntries(['list-reply', 'broadcast', 'restore', 'other'].map(cause => [
      cause, linkView(sessionsFullRecords[cause]),
    ])),
    // the peer diet's per-type drop count, copied so a caller cannot mutate the store.
    peerDiet: { ...(store.peerDiet && typeof store.peerDiet === 'object' ? store.peerDiet : {}) },
    byType,
  };
} // trailing-hour tunnel-lane economy + the mobile broadcast diet. The flush calls admittedWsSend directly, never _wsSend (re-entering the funnel would coalesce a coalesced payload).

// the seed-flow-pause
// early return every _wsSend call must honor -- the out-of-order/reseed-loop wedge from the
// failure this guards against. Every _wsSend call site shares this one function so they
// cannot drift.
function _seedFlowPausedFor(ws, sessionId, channelOrType) {
  return !!(S.CTM_FLOW_SEED_EXEMPT_ENABLED && sessionId
    && ws?._seedFlowPauseUntil instanceof Map
    && Number(ws._seedFlowPauseUntil.get(sessionId) || 0) > Date.now()
    && /(?:snapshot|seed|terminal-activation)/.test(String(channelOrType || '')));
}

// one env-context map per connection, keyed by sessionId ('' for
// sessionless traffic) -- lives on the ws object so it dies with the socket.
function _envCtxForSession(ws, sessionId) {
  if (!ws) return S._protocolMessages.createEnvCtx();
  if (!(ws._envCtxBySession instanceof Map)) ws._envCtxBySession = new Map();
  const key = String(sessionId || '');
  let ctx = ws._envCtxBySession.get(key);
  if (!ctx) {
    ctx = S._protocolMessages.createEnvCtx();
    ws._envCtxBySession.set(key, ctx);
  }
  return ctx;
}

function _wsSend(ws, payload, options) {
  const opts = typeof options === 'function' ? { callback: options } : { ...(options || {}) };
  // a serializer-built session-list string is stamped by a splice (no per-socket
  // JSON.parse + JSON.stringify) and names its channel so admission never parses it again. A solicited
  // or restore list (a `cause`) re-seeds the page's order outside the serializer's lineage.
  const listStamp = typeof _parityListStream === 'object' && _parityListStream.parityEnabled()
    ? _parityListStream.stampSessionListEnv(payload, (stub) => S._protocolMessages.stampEnv(stub, _envCtxForSession(ws, ''))) : null;
  if (listStamp) { payload = listStamp.payload; opts.channel = opts.channel || listStamp.decoded.type; if (opts.cause && ws) ws._sessionsListOrderSeq = null; }
  let decoded = listStamp ? listStamp.decoded : S.normalizeWsPayload(payload);
  const sessionId = String(opts.sessionId || decoded?.id || decoded?.sessionId || decoded?.ctmSessionId || '');
  // Stamp `env` on every non-exempt, not-yet-stamped
  // message at this single choke point. Frames (`frame`/`terminal-dirty`) are exempt -- see
  // protocol/messages.js header (byte-budget risk). Uses the per-(ws,session)
  // connection-scoped epoch (default 0).
  if (decoded && typeof decoded === 'object' && !Buffer.isBuffer(decoded)
      && !S._protocolMessages.isExempt(decoded.type)
      // Cold bootstrap is a deliberately exact, size-bounded replacement for
      // the activation/keyframe envelope. An ambient env object would make its
      // wire shape non-canonical and invalidate the measured 256 KiB contract.
      && decoded.type !== 'terminal-bootstrap-result'
      && decoded.type !== 'terminal-bootstrap-ready'
      && !(decoded.env && typeof decoded.env === 'object')) {
    const ctx = _envCtxForSession(ws, sessionId);
    S._protocolMessages.stampEnv(decoded, ctx);
    if (typeof payload === 'string') payload = JSON.stringify(decoded);
    // else: payload IS decoded (same object reference) -- the mutation above already applies.
  }
  // dev-fault-injection blackholes every outbound message for a targeted session (see lib/api/dev-fault.js).
  if (sessionId && S.devFaultApi.shouldWithholdInputReady(sessionId)) return S.ADMISSION_RESULTS.DROPPED_BACKPRESSURE;
  if (_seedFlowPausedFor(ws, sessionId, opts.channel || decoded?.type)) {
    return S.ADMISSION_RESULTS.DROPPED_BACKPRESSURE;
  }
  // the peer diet, beside the mobile diet below. A hub peer link is not
  // a browser: it consumes only the session-less frame types lib/peer-link-frame-policy.js names
  // (the seven the hub's relay routes), so a session-less `session-activity` / `files-changed` /
  // `review-projects-updated` would cross the tunnel only to be reported unrouted and dropped
  // there. Same contract as the mobile diet: the message was HANDLED, so the callback gets no error
  // and the CTM_WS_SEND_DROPPED tail below is never reached. A browser socket (no peer link) and
  // every message naming a session take exactly today's path.
  if (peerLinkDropsFrame(ws?.peerLink, opts.channel || decoded?.type, sessionId)) {
    opts.callback?.();
    _recordPeerDietDrop(S._wsOutbound, opts.channel || decoded?.type);
    return S.ADMISSION_RESULTS.DROPPED_DIET;
  }
  if (S._tunnelLaneGovernor.isMobileDroppedChannel(ws, opts.channel || decoded?.type)) { opts.callback?.(); return S.ADMISSION_RESULTS.DROPPED_DIET; } else if (S._tunnelLaneGovernor.admit(ws, opts.channel || decoded?.type, payload, sessionId, opts.class) === 'coalesce') { opts.callback?.(); return S.ADMISSION_RESULTS.COALESCED; } // the mobile diet drops types the phone has no handler for; the tunnel lane governor coalesces stream-class payloads once the socket is over its trailing-hour budget. Both HANDLED the message (the caller's callback gets no error), so both return before the CTM_WS_SEND_DROPPED tail below — see lib/tunnel-lane-governor.js.
  const callback = opts.callback;
  let callbackSettled = false;
  if (callback) {
    opts.callback = (error) => {
      if (callbackSettled) return;
      callbackSettled = true;
      callback(error);
    };
  }
  // the client-visibility
  // resolver is deleted and admission has no visibility input left -- the frame channel bypasses
  // this function entirely (server.js's 'frame' worker-message handler calls client.send
  // directly, see).
  const result = S.admittedWsSend(ws, payload, {
    ...opts,
    sessionId,
    admissionEnabled: S.CTM_WS_SEND_ADMISSION_ENABLED,
    sustainedBehindMs: S.CTM_WS_BACKPRESSURE_SUSTAINED_MS,
    onDroppedBackpressure: (details) => {
      if (sessionId && typeof terminalTail._markStreamBehind === 'function') {
        terminalTail._markStreamBehind(ws, sessionId, Number(opts.lastSeq || decoded?.seq || 0));
      }
      opts.onDroppedBackpressure?.(details);
    },
    onClosedBackpressure: (details) => {
      // Hard-closes are rare and socket-terminating (the client's connection is gone) — always
      // log, no throttle, so socket-churn incidents can be attributed after the fact.
      console.warn(`[ws-admission] HARD-CLOSE 4009 client=${ws?.clientId || '?'} gen=${ws?.socketGeneration || 0} session=${details?.sessionId || sessionId || '-'} channel=${details?.channel || opts.channel || '?'} buffered=${ws?.bufferedAmount || 0}`);
      opts.onClosedBackpressure?.(details);
    },
  });
  const counterKey = S._WS_ADMISSION_COUNTER_KEY[result];
  if (counterKey) {
    S._wsAdmissionCounters[counterKey] += 1;
    const trafficClass = S.classifyWsPayload(decoded || payload, opts.class);
    if (S._wsAdmissionByClass[trafficClass]) S._wsAdmissionByClass[trafficClass][counterKey] += 1;
    if (sessionId && String(decoded?.type || opts.channel || '').startsWith('memda-')) {
      let counters = S._memdaAdmissionBySession.get(sessionId);
      if (!counters) {
        counters = {
          interactive: { sent: 0, droppedBackpressure: 0, closedBackpressure: 0 },
          stream: { sent: 0, droppedBackpressure: 0, closedBackpressure: 0 },
          bulk: { sent: 0, droppedBackpressure: 0, closedBackpressure: 0 },
        };
        S._memdaAdmissionBySession.set(sessionId, counters);
        if (S._memdaAdmissionBySession.size > 512) {
          S._memdaAdmissionBySession.delete(S._memdaAdmissionBySession.keys().next().value);
        }
      }
      counters[trafficClass][counterKey] += 1;
    }
  }
  if (result === S.ADMISSION_RESULTS.SENT) {
    // outbound bytes for THIS client (one _wsSend call is one recipient -- a broadcast is
    // one call per client, which is the per-client number asks for). `decoded?.type` is the
    // wire type; opts.channel covers the sends that carry no `type`; classifyWsPayload is the same
    // class authority the admission tallies above use.
    _recordWsOutbound(
      S._wsOutbound,
      decoded?.type || opts.channel || 'unknown',
      S.classifyWsPayload(decoded || payload, opts.class),
      _wsOutboundBytes(payload),
      _wsOutboundLinkKey(ws),
      // the caller's declared cause for a full `sessions` frame (list-reply / restore);
      // undefined for every other send, which the counter reads as the broadcast default.
      opts.cause,
    );
  }
  if (callback && !callbackSettled && result !== S.ADMISSION_RESULTS.SENT) {
    callbackSettled = true;
    callback(Object.assign(new Error(result), { code: 'CTM_WS_SEND_DROPPED' }));
  }
  return result;
}
// (delivery-path reset): a keyframe-req is never dropped or NACKed. Per (ws
// connection, session id) a request relays immediately unless one already relayed within
// KEYFRAME_FLOOR_MS; inside the floor it arms exactly ONE trailing timer (latest opts win) that
// relays when the floor ends. State lives on the socket (ws._keyframeFloorAt /
// ws._keyframeFloorTimers) so it dies with the connection.
function _postKeyframeReq(ws, sessionId, opts = {}) {
  if (!ws || ws.readyState !== 1 || !sessionId) return false;
  S.headlessWorker.postMessage({
    type: 'keyframe-req',
    sessionId,
    clientId: ws.clientId || '',
    socketGeneration: Number(ws.socketGeneration || 0),
    requestToken: String(opts.requestToken || '').slice(0, 128),
    contentRecoveryEpoch: Math.max(0, Number(opts.contentRecoveryEpoch || 0)),
    reason: String(opts.reason || '').slice(0, 48), // report-only, client's stated keyframe-req reason
    // pipelined-deltas the client's committed baseline seq, only when valid (absent = serve).
    ...(Number.isSafeInteger(opts.haveSeq) && opts.haveSeq >= 0 ? { haveSeq: opts.haveSeq } : {}),
  });
  return true;
}
function _requestKeyframeGrant(ws, sessionId, opts = {}) {
  if (!ws || !sessionId) return false;
  if (!(ws._keyframeFloorAt instanceof Map)) ws._keyframeFloorAt = new Map();
  if (!(ws._keyframeFloorTimers instanceof Map)) ws._keyframeFloorTimers = new Map();
  const decision = S.decideKeyframeFloor(ws._keyframeFloorAt, sessionId, Date.now());
  if (decision.action === 'send') {
    const priorTimer = ws._keyframeFloorTimers.get(sessionId);
    if (priorTimer) clearTimeout(priorTimer);
    ws._keyframeFloorTimers.delete(sessionId);
    return _postKeyframeReq(ws, sessionId, opts);
  }
  // Inside the floor: one trailing timer per (ws, sessionId). A second request arriving before
  // it fires just updates the pending opts (latest requestToken/reason wins) -- never a second
  // timer.
  const existingTimer = ws._keyframeFloorTimers.get(sessionId);
  if (existingTimer) {
    existingTimer._pendingOpts = opts;
    return true;
  }
  const timer = setTimeout(() => {
    ws._keyframeFloorTimers.delete(sessionId);
    if (ws.readyState !== 1) return;
    ws._keyframeFloorAt.set(sessionId, { lastSentAt: Date.now() });
    _postKeyframeReq(ws, sessionId, timer._pendingOpts || {});
  }, Math.max(1, Number(decision.dueInMs) || 1));
  timer.unref?.();
  timer._pendingOpts = opts;
  ws._keyframeFloorTimers.set(sessionId, timer);
  return true;
}
// Clears any pending trailing-floor timer(s) so a closed/unsubscribed socket never fires a
// keyframe-req into a stale worker post. Called on ws close and on explicit unsubscribe.
function _clearKeyframeFloorTimers(ws, sessionId) {
  if (!(ws?._keyframeFloorTimers instanceof Map)) return;
  if (sessionId) {
    const timer = ws._keyframeFloorTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    ws._keyframeFloorTimers.delete(sessionId);
    return;
  }
  for (const timer of ws._keyframeFloorTimers.values()) clearTimeout(timer);
  ws._keyframeFloorTimers.clear();
}
// threshold:1 — createDropThrottle treats 0 as "use default (20)", and warns when count EXCEEDS
// the threshold; 1 gives the earliest real warn (2nd drop in a window) without the default's
// 21-drop silence.
function _noteKeyframeReqDropped(sessionId, ws, reason) {
  recordSessionDiagnostic(sessionId, 'keyframe-req-dropped', {
    reason: String(reason || 'unknown'),
    clientId: String(ws?.clientId || ''),
    socketGeneration: Number(ws?.socketGeneration || 0),
  });
}
function _notifyStateSyncClientAttached(sessionId, ws) {
  if (!sessionId || !ws) return;
  try {
    S.headlessWorker.postMessage({
      type: 'client-attached',
      sessionId,
      clientId: String(ws.clientId || ''),
      socketGeneration: Number(ws.socketGeneration || 0),
    });
  } catch (error) {
    _reportWorkerIpc('client-attached', error, sessionId);
  }
}
function _subscribeStateSyncClient(ws, sessionId, source = 'unknown', opts = {}) {
  const id = String(sessionId || '');
  if (!ws || !id || !S.sessions.get(id)) {
    S._stateSyncUnknownSubscriptionRejected += 1;
    if ((S._stateSyncUnknownSubscriptionRejected & 63) === 1) {
      console.warn(`[state-sync] rejected subscription for unknown live session source=${String(source || 'unknown').slice(0, 48)} count=${S._stateSyncUnknownSubscriptionRejected}`);
    }
    return false;
  }
  if (!S.sessionAttachmentAuthority.subscribe(ws, id, { source })) return false;
  // a set-visible that arrived before this subscribe was rejected (unknown-viewer) and
  // never re-sent, so the visibility mirror stays empty and painted never becomes true. Now
  // that the viewer is attached, re-project whatever the client last declared visible.
  S.sessionPaint.reapplyForAttach(ws, id);
  // a geometry claim parked
  // because this socket wasn't yet subscribed for the session gets one shot to replay
  // now that it is. sessionGeometryAuthorityHandler is required further down in file
  // order (~L2919) but that's fine at call time -- this function only runs after boot.
  S.sessionGeometryAuthorityHandler.replayParkedGeometryClaim(ws, id);
  // Atomic activation already installed this exact delivery generation in the worker. Sending
  // client-attached here would re-open the pre-activation forced-baseline race the gate closes.
  if (!opts.skipWorkerAttach) _notifyStateSyncClientAttached(id, ws);
  return true;
}

// A v3-capable creator cannot reserve its per-session gate until the browser receives
// `created` and mounts xterm. Keep the server-side subscription (so early PTY bytes remain
// attributable), but do not publish ordinary worker ownership ahead of that gate. This is
// selection only: protocol reservation remains inside the activation orchestrator.
function _stateSyncCreateSubscriptionOptions(ws, sessionId) {
  return S.sessionAttachmentAuthority.createSubscriptionOptions(ws, sessionId);
}

// a delivery
// that stops getting frames must record WHY it left, and the detach post is the only place that
// knows. One unthrottled row the first time a (session, clientId, socketGeneration, source) key is
// ever seen (so a single quiet detach is still visible), then a throttled count row while it churns
// -- the same first-seen + throttled pair _noteStateSyncFrameDrop uses (28-terminal-tail.js). Both
// limiters are built lazily: this part loads before init/01 installs them on S.
//
// The key carries socketGeneration (a reconnecting client's stale socket
// must not shadow the new one), and 'socket-close' skips the unthrottled first-seen row entirely:
// a page socket closing detaches from EVERY session it was subscribed to, so the per-session
// first-seen row would be ~110 rows on one page refresh. The keyed/5 s-throttled count row below
// still covers it.
const DETACH_FIRST_SEEN_SUPPRESSED_SOURCES = new Set(['socket-close']);
let _stateSyncDeliveryDetachFirstSeen = null;
let _stateSyncDeliveryDetachThrottle = null;
function _noteStateSyncDeliveryDetached(sessionId, ws, opts, hasOtherSubscriber) {
  if (!sessionId) return;
  if (!_stateSyncDeliveryDetachFirstSeen) {
    _stateSyncDeliveryDetachFirstSeen = S.createFirstOccurrenceTracker({ cap: 2048 });
    _stateSyncDeliveryDetachThrottle = S.createDropThrottle({ threshold: 1, throttleMs: 5000 });
  }
  const clientId = String(ws?.clientId || '');
  const socketGeneration = Number(ws?.socketGeneration || 0);
  const source = String((opts && opts.source) || '');
  const key = `${sessionId}\x00${clientId}\x00${socketGeneration}\x00${source}`;
  const alsoSubscribed = !!hasOtherSubscriber;
  if (!DETACH_FIRST_SEEN_SUPPRESSED_SOURCES.has(source)
      && _stateSyncDeliveryDetachFirstSeen.noteFirst(key)) {
    recordSessionDiagnostic(sessionId, 'state-sync-delivery-detached', {
      clientId, socketGeneration, source, hadOtherSubscriber: alsoSubscribed, firstSeen: true,
    });
  }
  const reported = _stateSyncDeliveryDetachThrottle.note(key, 'detach');
  if (reported == null) return;
  recordSessionDiagnostic(sessionId, 'state-sync-delivery-detached', {
    clientId, socketGeneration, source, hadOtherSubscriber: alsoSubscribed, count: reported,
  });
}

function _postWorkerClientDetached(sessionId, ws, opts = {}) {
  const session = S.sessions.get(sessionId);
  const hasOtherSubscriber = Array.isArray(session?.clients) && session.clients.some(client => (
    client
    && client !== ws
    && client.readyState === 1
    && pdbOwner.isSubscribed(client, sessionId)
  ));
  try {
    S.headlessWorker.postMessage({
      type: 'client-detached',
      sessionId,
      clientId: String(ws?.clientId || ''),
      socketGeneration: Number(ws?.socketGeneration || 0),
      fenced: opts.fenced === true && !hasOtherSubscriber,
    });
    // Rows only: the detach itself is unchanged -- this records the departure and its source.
    _noteStateSyncDeliveryDetached(sessionId, ws, opts, hasOtherSubscriber);
  } catch (error) {
    _reportWorkerIpc('client-detached', error, sessionId);
  }
}

function _notifyStateSyncClientDetached(sessionId, ws, opts = {}) {
  if (!sessionId) return;
  try {
    void S.sessionAttachmentAuthority.observeDisconnected({
      sessionId: String(sessionId),
      clientId: String(ws?.clientId || ''),
      socketGeneration: Number(ws?.socketGeneration || 0),
      source: String(opts.source || (opts.fenced ? 'fenced' : 'detach')),
    });
  } catch (error) {
    recordSessionDiagnostic(sessionId, 'terminal-attachment-authority-rejected', {
      violation: 'dispatch-threw',
      kind: 'disconnect',
    });
  }
  _postWorkerClientDetached(sessionId, ws, opts);
}


function _scheduleWakeManifest(ws, message) {
  if (!S.CTM_WAKE_MANIFEST_ENABLED || !ws || ws.readyState !== 1) return;
  ws._pendingWakeResync = message;
  if (ws._wakeManifestTimer) return;
  ws._wakeManifestTimer = setTimeout(() => {
    ws._wakeManifestTimer = null;
    const request = ws._pendingWakeResync || {};
    ws._pendingWakeResync = null;
    if (ws.readyState !== 1) return;
    const requested = (Array.isArray(request.sessions) ? request.sessions : []).slice(0, 64);
    const activeSessionId = String(request.activeSessionId || '');
    // (delivery-path reset): the heal ladder that used to feed an extra `dirty` signal
    // here (a session with a deferred heal) is deleted -- buildWakeManifest's own dirty check
    // (seq !== the client's reported lastSeq) is the real, still-correct trigger and was always
    // OR'd with this one; nothing is lost.
    const manifest = S.buildWakeManifest({
      requestedSessions: requested,
      currentSession: (id) => {
        const session = S.sessions.get(id);
        return {
          // fix: reads
          // `_stateSyncSourceSeqBySession` -- the ROUTE fact of the last frame seq this SOCKET was
          // sent for this session -- not the diagnostics-only client-state-sync ledger.
          seq: Number(ws._stateSyncSourceSeqBySession?.get(id) || 0),
          epoch: Number(session?._terminalLifecycleCounter || 0),
          status: String(session?._serverLiveStatus || session?.status || session?.liveStatus || 'unknown'),
          dirty: false,
        };
      },
    });
    manifest.hiddenForMs = Math.max(0, Number(request.hiddenForMs) || 0);
    manifest.activeSessionId = activeSessionId;
    const active = manifest.sessions.find(row => row.id === activeSessionId);
    if (active?.dirty && S.sessions.has(activeSessionId)) {
      _subscribeStateSyncClient(ws, activeSessionId, 'wake-manifest');
      // (delivery-path reset): wake-resync's keyframe request now relays through
      // the same 250 ms trailing floor as every other keyframe-req -- no separate 15 s
      // admission ledger. The floor still bounds repeated wake-resync messages per socket
      // (a burst inside the floor collapses to one trailing relay); it just never drops.
      try {
        _requestKeyframeGrant(ws, activeSessionId, { reason: 'wake-manifest' });
      } catch (error) {
        _reportWorkerIpc('keyframe', error, activeSessionId);
      }
    }
    _wsSend(ws, manifest, { class: 'interactive', channel: 'wake-manifest' });
  }, Math.max(0, Number(process.env.CTM_WAKE_MANIFEST_ASSEMBLY_MS) || 25));
  ws._wakeManifestTimer.unref?.();
}
function _recordResumePromptLatency(elapsedMs, atMs = Date.now()) {
  const ms = Number(elapsedMs);
  if (!Number.isFinite(ms) || ms < 0) return;
  S._resumePromptLatencyRing.push({ elapsedMs: ms, atMs: Number(atMs) || Date.now() });
  if (S._resumePromptLatencyRing.length > RESUME_PROMPT_LATENCY_RING_LIMIT) {
    S._resumePromptLatencyRing.splice(0, S._resumePromptLatencyRing.length - RESUME_PROMPT_LATENCY_RING_LIMIT);
  }
}

// the session-host manager's onDiagnostic seam (it has no DB
// access itself). Today's only event is 'host-crash'; console-logged so it is
// at least visible even though (deliberately) not written to session_diagnostics
// -- a host crash is not scoped to one session.
function _recordHostLifecycleDiagnostic(event, details = {}) {
  console.warn(`[session-host-diagnostic] ${event}`, details);
}
function _recordThreadpoolDiagnostic(snapshot) {
  if (!snapshot || !snapshot.hostId) return;
  const now = Date.now();
  const lastState = S._threadpoolDiagLastState.get(snapshot.hostId);
  const isTransition = lastState !== snapshot.state;
  S._threadpoolDiagLastState.set(snapshot.hostId, snapshot.state);
  const lastAt = S._threadpoolDiagLastAt.get(snapshot.hostId) || 0;
  if (!isTransition && now - lastAt < THREADPOOL_DIAG_MIN_INTERVAL_MS) return;
  S._threadpoolDiagLastAt.set(snapshot.hostId, now);
  recordSessionDiagnostic('__host__', 'host-threadpool', snapshot);
}
function reportDiskHygieneError(err) {
  const message = String(err?.message || err);
  if (S._diskHygieneLogged.has(message)) return;
  S._diskHygieneLogged.add(message);
  console.warn(`[disk-hygiene] ${message}`);
}
async function runDiskHygiene() {
  try {
    await require('../../lib/transcript-source').sweepStaleCacheTempsAsync({ force: true });
  } catch (err) {
    reportDiskHygieneError(err);
  }
  // Each fd gets its own try/catch: a rotation failure must never skip the cache sweep above (or
  // the other fd). On a dev instance, a TTY, or a shell redirect the inode check no-ops.
  const { rotateInheritedStdio } = require('../../lib/memda-log-rotation');
  for (const [fd, name] of [[1, 'ctm.log'], [2, 'ctm.err']]) {
    try { await rotateInheritedStdio({ fd, logPath: path.join(S._stdioLogDir, name) }); }
    catch (err) { reportDiskHygieneError(err); }
  }
}
async function _prepareImageCanaryStore() {
  if (S._imageCanaryStorePromise) return S._imageCanaryStorePromise;
  S._imageCanaryStorePromise = S.createMediaStore({
    dataDir: path.join(os.tmpdir(), `ctm-image-canary-${S._serverBootId}`),
    bootId: `canary-${S._serverBootId}`,
    assertDraftOwner: () => 'canary-local',
    projectEntry: async () => ({}),
  }).catch((err) => { S._imageCanaryStorePromise = null; throw err; });
  return S._imageCanaryStorePromise;
}
function _sessionMcpProfileSetting(source) {
  return S._normalizeMcpProfile(source?.mcp_profile ?? source?.mcpProfile);
}

function publicAgentHookPlan(plan) {
  if (!plan || typeof plan !== 'object') return plan;
  const { currentText, nextText, ...safePlan } = plan;
  return safePlan;
}
function _onRemoteMachineCatalogChanged() {
  psmartRouting._markStandupMaterializedDirty('remote-catalog');
  if (typeof S._ownerAskCatalogChanged === 'function') S._ownerAskCatalogChanged(); // owner-asks derived items follow a box's rows
  const signature = JSON.stringify(S.remoteMachineCatalog.machineTagInputs());
  if (signature === S._lastRecentMachineTagSignature) return;
  S._lastRecentMachineTagSignature = signature;
  scheduleRecent._advanceRecentCatalogGeneration();
}
function _observeSessionRuntimePaint(ws, msg) {
  return false;
}
function _logApprovalObsDrop(message) {
  const now = Date.now();
  if (now - S._approvalObsDropLogAt >= 10000) {
    S._approvalObsDropLogAt = now;
    console.warn(message);
  }
}

async function _runDiagnosticFlushSteps(steps, options = {}) {
  const prefix = String(options.prefix || 'diagnostic-flush');
  const report = typeof options.report === 'function' ? options.report : () => {};
  const details = options.fatal === true
    ? { severity: 'error', bypassRateLimit: true }
    : {};
  let failures = 0;
  for (const step of steps) {
    try {
      await step.run();
    } catch (error) {
      failures += 1;
      try { report(`${prefix}:${step.scope}`, error, details); } catch { /* expected: fatal cleanup must survive reporter failure */ }
    }
  }
  return failures;
}

async function _flushSessionDiagnosticsForExit(options = {}) {
  const fatal = options.fatal === true;
  const phase = String(options.phase || 'shutdown');
  return _runDiagnosticFlushSteps([
    // Drain open coalescing windows first so their accumulated occurrence counts survive exit.
    { scope: 'coalescer', run: () => S._sessionDiagnosticCoalescer.flushAll() },
    { scope: 'vrs-marginal-coalescer', run: () => S._visibleRevisionMarginalCoalescer.flushAll() },
    { scope: 'image-canary-rollup', run: () => S._imageCanaryRollup?.flushForExit() },
    { scope: 'session-batcher', run: () => S._diagBatcher.flushForExit() },
    { scope: 'approval-batcher', run: () => S._approvalObsBatcher.flushForExit() },
  ], {
    prefix: fatal ? 'fatal-shutdown:diagnostic-flush' : `${phase}:diagnostic-flush`,
    fatal,
    report: S.errorSink.report,
  });
}

// The ACTUAL recording path (in-memory ring + durable batcher) — what recordSessionDiagnostic
// used to be in full, before inserted the coalescer in front of it. Named distinctly so the
// coalescer's `emit` callback (which must call this, not the public recordSessionDiagnostic —
// calling the public one would re-enter the coalescer for an event name it might still match)
// and every other call site both go through one implementation.
function _recordSessionDiagnosticUncoalesced(sessionId, event, details) {
  try {
    const entry = S.sessionDiagnostics.record(sessionId, event, details);
    S._diagBatcher.enqueue(sessionId, event, details);
    if (entry && S.SESSION_DIAGNOSTIC_DEBUG) {
      console.warn(`[session-diagnostic] ${String(sessionId || '').slice(0, 8)} ${event}`, entry);
    }
    if (entry) S._reconnectDiagLogger.maybeLog(sessionId, event, details);
    return entry;
  } catch (error) {
    S.errorSink.report('diag-write-failed', error);
    return null;
  }
}

// the ONE agent-silence tracker for this
// process. It is created lazily (it needs this module's own recordSessionDiagnostic, so it cannot be
// built at require time) and reads nothing but session state — observe only.
let _agentSilenceTracker = null;
function _agentSilence() {
  if (!_agentSilenceTracker) {
    _agentSilenceTracker = createAgentSilenceTracker({
      record: (sessionId, event, details) => recordSessionDiagnostic(sessionId, event, details),
    });
  }
  return _agentSilenceTracker;
}

function recordSessionDiagnostic(sessionId, event, details = {}) {
  // `pty-resize-applied` has SEVERAL emitters (38-handle-client, 37-execute-geometry,
  // 53-restore-task, ...) — this is the one funnel that sees them all. It only LABELS an open
  // episode's resolution; it never suppresses the row.
  if (event === 'pty-resize-applied') _agentSilence().noteResize(sessionId, Date.now());
  // Absorbed into an open coalescing window (or opened a new one) — the aggregate row lands
  // later via the coalescer's own `emit` (_recordSessionDiagnosticUncoalesced above), not here.
  if (S._sessionDiagnosticCoalescer.record(sessionId, event, details)) return null;
  return _recordSessionDiagnosticUncoalesced(sessionId, event, details);
}
function _sessionGeometryDiagnosticSnapshot(session) {
  const lease = S._geometryLease(session, session?.id);
  const boundedLease = lease && Number(lease.ownerGeneration || 0) > 0 ? {
    socketGeneration: Math.max(0, Number(lease.socketGeneration) || 0),
    ownerGeneration: Math.max(0, Number(lease.ownerGeneration) || 0),
    measurementId: Math.max(0, Number(lease.measurementId) || 0),
    layoutEpoch: Math.max(0, Number(lease.layoutEpoch) || 0),
    cols: Math.max(0, Number(lease.cols) || 0),
    rows: Math.max(0, Number(lease.rows) || 0),
  } : null;
  const boundedPending = (pending) => pending ? {
    cols: Math.max(0, Number(pending.cols) || 0),
    rows: Math.max(0, Number(pending.rows) || 0),
    reason: String(pending.reason || '').slice(0, 48),
    ownerGeneration: Math.max(0, Number(pending.geometryFence?.ownerGeneration) || 0),
    measurementId: Math.max(0, Number(pending.geometryFence?.measurementId) || 0),
  } : null;
  return {
    pty: {
      cols: Math.max(0, Number(session?._ptyCols) || 0),
      rows: Math.max(0, Number(session?._ptyRows) || 0),
    },
    lease: boundedLease,
    pending: {
      stream: boundedPending(session?._pendingPrimaryPtyResize),
      rowsFlap: boundedPending(session?._rowsFlapPending),
    },
  };
}

function _recordTerminalGeometryClaimDiagnostic(session, sessionId, clientId, details) {
  if (!session || !sessionId) return false;
  if (!(session._geometryClaimDiagnosticState instanceof Map)) {
    session._geometryClaimDiagnosticState = new Map();
  }
  const clientHash = crypto.createHash('sha256').update(String(clientId || '')).digest('hex').slice(0, 8);
  const key = [
    clientHash,
    String(details?.disposition || 'rejected'),
    String(details?.reason || 'claim-invalid'),
    Math.max(0, Number(details?.ownerGeneration) || 0), Math.max(0, Number(details?.measurementId) || 0), `${Number(details?.claimCols) || 0}x${Number(details?.claimRows) || 0}`,
  ].join(':');
  const now = Date.now();
  const previous = session._geometryClaimDiagnosticState.get(key) || { at: 0, suppressed: 0 };
  if (previous.at && now - previous.at < 1000) {
    previous.suppressed += 1;
    session._geometryClaimDiagnosticState.set(key, previous);
    return false;
  }
  session._geometryClaimDiagnosticState.delete(key);
  session._geometryClaimDiagnosticState.set(key, { at: now, suppressed: 0 });
  while (session._geometryClaimDiagnosticState.size > 64) {
    session._geometryClaimDiagnosticState.delete(session._geometryClaimDiagnosticState.keys().next().value);
  }
  recordSessionDiagnostic(sessionId, 'terminal-geometry-claim', {
    ...details,
    clientHash,
    suppressedCount: Math.min(1000, Math.max(0, Number(previous.suppressed) || 0)),
  });
  return true;
}

// Real client websocket connections get a per-connection `clientId` at
// handshake time (see ws.on('connection', ...) below); remote-relay / phone
// API callers invoke handleInput with a bare `{ auth }` stand-in that has no
// such identity. Cheap, no-allocation source label for attributing who wrote
// a given byte to the PTY.
function _inputSourceLabel(ws) {
  return ws && ws.clientId ? 'websocket-client' : 'remote-api';
}

// the session's current status at the moment of the key -- the status ledger's own verdict
// (`${status}|${reason}`, written by lib/session-status-runtime.js ensureLedger on every
// transition: running | needs_you | waiting_input | idle | ...). A read of the ONE
// verdict, never a second computation from bus/activity facts; '' when no ledger yet.
function _inputAbortKeySessionStatus(session) {
  const verdictKey = session && typeof session._statusVerdictKey === 'string' ? session._statusVerdictKey : '';
  return verdictKey ? verdictKey.split('|')[0] : '';
}

// Attribution trail for the two control bytes that can silently abort a
// running agent turn (bare ESC, Ctrl-C) — see lib/turn-abort-key-detect.js
// for why the match must stay this narrow. Coalesced per-session/per-key so a
// held key or auto-repeat burst records once, not once-per-repeat.
//
// the row also carries the session phase (status-ledger verdict), the TUI-mode
// facts (altScreen/overlay/backtrack — overlay/backtrack land via), the
// client key metadata (repeat) and sinceLastInputMs, plus the count of same-key
// presses the 500 ms window dropped (`coalesced`), and one console.warn line per
// recorded row. Only ever the fixed key label — never the input bytes.
function _recordInputAbortKeyDiagnostic(session, sessionId, ws, inputData, now, meta = {}) {
  const key = S.classifyTurnAbortKey(inputData);
  if (!key) return;
  if (!session._abortKeyDiagAt) session._abortKeyDiagAt = {};
  if (!S.shouldRecordTurnAbortKey(session._abortKeyDiagAt, key, now)) {
    // Dropped by the coalescing window: count it so the next recorded row reports how many
    // presses it stood in for. Bounded per session/key; reset when the row records.
    if (!session._abortKeyDiagCoalesced) session._abortKeyDiagCoalesced = { escape: 0, 'ctrl-c': 0 };
    session._abortKeyDiagCoalesced[key] = (session._abortKeyDiagCoalesced[key] || 0) + 1;
    return;
  }
  const coalescedCount = session._abortKeyDiagCoalesced ? (session._abortKeyDiagCoalesced[key] || 0) : 0;
  if (session._abortKeyDiagCoalesced) session._abortKeyDiagCoalesced[key] = 0;
  const phase = _inputAbortKeySessionStatus(session);
  const tuiModes = session._tuiModes || null;
  const altScreen = tuiModes ? tuiModes.altScreen === true : false;
  const overlay = (tuiModes && tuiModes.overlay) || '';
  const backtrack = (tuiModes && tuiModes.backtrack) || '';
  const keyMeta = meta && meta.keyMeta;
  const repeat = keyMeta && typeof keyMeta.repeat === 'boolean' ? keyMeta.repeat : null;
  const prevInputTs = Math.max(0, Math.floor(Number(meta && meta.prevInputTs) || 0));
  const sinceLastInputMs = prevInputTs ? Math.max(0, Math.floor(now - prevInputTs)) : null;
  const source = _inputSourceLabel(ws);
  recordSessionDiagnostic(sessionId, 'input-abort-key', {
    key,
    source,
    agentType: S.detectAgentType(session.cmd || '') || '',
    phase,
    altScreen,
    overlay,
    backtrack,
    repeat,
    sinceLastInputMs,
    coalesced: Math.max(0, Math.floor(Number(coalescedCount) || 0)),
  });
  console.warn(`[input-abort-key] session=${String(sessionId || '').slice(0, 8)} key=${key} phase=${phase} alt=${altScreen} overlay=${overlay} backtrack=${backtrack} repeat=${repeat} src=${source}`);
}
exports._readPerfCertificationLedger = _readPerfCertificationLedger;
exports._reportWorkerIpc = _reportWorkerIpc;
exports._setShadowSuppressed = _setShadowSuppressed;
exports._resumeShadowAfterBoot = _resumeShadowAfterBoot;
exports.projectionFailureDiagnostic = projectionFailureDiagnostic;
exports._activationPressureSummary = _activationPressureSummary;
exports._noteTypingInteraction = _noteTypingInteraction;
exports._codexInputTraceContext = _codexInputTraceContext;
exports._pruneStaleGridThrottleState = _pruneStaleGridThrottleState;
exports._admitStaleGridServe = _admitStaleGridServe;
exports._ensureSessionOutputGapWatchdog = _ensureSessionOutputGapWatchdog;
exports._wsOutboundBytes = _wsOutboundBytes;
exports._wsOutboundLinkKey = _wsOutboundLinkKey;
exports._recordWsOutbound = _recordWsOutbound;
exports._wsOutboundDiagnostics = _wsOutboundDiagnostics;
exports._seedFlowPausedFor = _seedFlowPausedFor;
exports._envCtxForSession = _envCtxForSession;
exports._wsSend = _wsSend;
exports._postKeyframeReq = _postKeyframeReq;
exports._requestKeyframeGrant = _requestKeyframeGrant;
exports._clearKeyframeFloorTimers = _clearKeyframeFloorTimers;
exports._noteKeyframeReqDropped = _noteKeyframeReqDropped;
exports._notifyStateSyncClientAttached = _notifyStateSyncClientAttached;
exports._subscribeStateSyncClient = _subscribeStateSyncClient;
exports._stateSyncCreateSubscriptionOptions = _stateSyncCreateSubscriptionOptions;
exports._postWorkerClientDetached = _postWorkerClientDetached;
exports._notifyStateSyncClientDetached = _notifyStateSyncClientDetached;
exports._scheduleWakeManifest = _scheduleWakeManifest;
exports._recordResumePromptLatency = _recordResumePromptLatency;
exports._recordHostLifecycleDiagnostic = _recordHostLifecycleDiagnostic;
exports._recordThreadpoolDiagnostic = _recordThreadpoolDiagnostic;
exports.reportDiskHygieneError = reportDiskHygieneError;
exports.runDiskHygiene = runDiskHygiene;
exports._prepareImageCanaryStore = _prepareImageCanaryStore;
exports._sessionMcpProfileSetting = _sessionMcpProfileSetting;
exports.publicAgentHookPlan = publicAgentHookPlan;
exports._onRemoteMachineCatalogChanged = _onRemoteMachineCatalogChanged;
exports._observeSessionRuntimePaint = _observeSessionRuntimePaint;
exports._logApprovalObsDrop = _logApprovalObsDrop;
exports._runDiagnosticFlushSteps = _runDiagnosticFlushSteps;
exports._flushSessionDiagnosticsForExit = _flushSessionDiagnosticsForExit;
exports._recordSessionDiagnosticUncoalesced = _recordSessionDiagnosticUncoalesced;
exports.recordSessionDiagnostic = recordSessionDiagnostic;
exports._agentSilence = _agentSilence;
exports._sessionGeometryDiagnosticSnapshot = _sessionGeometryDiagnosticSnapshot;
exports._recordTerminalGeometryClaimDiagnostic = _recordTerminalGeometryClaimDiagnostic;
exports._inputSourceLabel = _inputSourceLabel;
exports._recordInputAbortKeyDiagnostic = _recordInputAbortKeyDiagnostic;
