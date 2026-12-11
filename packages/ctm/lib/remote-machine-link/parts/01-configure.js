'use strict';
const S = require('../state');
const PING_MISS_LIMIT = 2;
const HEARTBEAT_MS = 15000;
const PENDING_SEND_MAX = 64;



/** Test/host seam: override any production dependency (registry, WebSocket, timers, clock, log). */
function configure(deps) {
  S._injected = deps && typeof deps === 'object' ? deps : null;
}

/** set the diagnostics sink the production `recordDiagnostic` dep forwards to. A
 * non-function clears it, so a `configure()` without a reporter can never leave a stale one behind.
 */
function setDiagnosticsSink(fn) {
  S._diagnosticsSink = typeof fn === 'function' ? fn : null;
}

//
// Dependencies (lazy: a pure unit test must never load db.js / machine-registry)
//

function _defaultMachineRow(machineId, deps) {
  const registry = require('../../machine-registry');
  const db = require('../../../db-owner-client');
  const listed = registry.listMachines({ db }) || {};
  const machines = Array.isArray(listed.machines) ? listed.machines : [];
  return machines.find((row) => S._string(row.instanceId, 160) === S._string(machineId, 160)) || null;
}

function _productionDeps() {
  return {
    env: process.env,
    now: () => Date.now(),
    random: Math.random,
    setTimeoutFn: global.setTimeout,
    clearTimeoutFn: global.clearTimeout,
    setIntervalFn: global.setInterval,
    clearIntervalFn: global.clearInterval,
    // The machine ROW (url/enabled/health), through the same registry read the routes and use.
    machineRow: _defaultMachineRow,
    // the box announced a planned restart (a `restarting` hold for its bounded
    // grace), and its `hello` on a re-opened link proves it is back and ENDS that hold. Lazily
    // required (with the same db the row read uses) and injectable — a unit test spies, never loads.
    notePlannedRestart: (machineId, opts) => require('../../machine-registry').notePlannedRestart(machineId, opts, { db: require('../../../db-owner-client') }),
    notePlannedRestartEnded: (machineId) => require('../../machine-registry').notePlannedRestartEnded(machineId, {}, { db: require('../../../db-owner-client') }),
    // the CONTROL link's `hello` is a reachability OBSERVATION (see `noteHelloNote`).
    noteLinkHello: (machineId) => require('../../machine-registry').noteLinkHello(machineId, {}, { db: require('../../../db-owner-client') }),
    // Which machine owns a ctm session id (lib/remote-machine-create.js's mirror registry, which
    // widened to the union over the live catalog and the at-rest sync mirror rows).
    mirrorFor: (sessionId) => S.remoteMachineCreate.getMirrorSessionMachine(sessionId), localSession: (sessionId) => require('../../../server-state').getSession(sessionId), // the OTHER half of `mirrorFor` — "does this hub own the session itself?"; the SAME `localSession` dep name lib/hub-bridge-ops.js:473 and lib/remote-machine-catalog.js:171 already use, and read only at the mirror-miss exit, so it costs one Map.get behind an already-cached require. Folded onto this line for the 1500-line cap.
    // catalog lane. The hooks are lazy `require`s and the catalog never requires THIS module
    // back (it takes the link as a peer wired by server.js), so the lib/** graph stays acyclic.
    onLinkReady: (link) => { try { require('../../remote-machine-catalog').onLinkReady(link); } catch { /* expected: a catalog fault must never break the link */ } },
    onSessionList: (link, rows, frame, opts) => { try { require('../../remote-machine-catalog').recordSessionList(link.machineInstanceId, rows, undefined, { provisional: !!(frame && (frame.restoring === true || frame.complete === false)), delta: !!(opts && opts.delta) }); } catch { /* expected: ditto — the box's list is a freshness bonus, not a link obligation */ } },
    onRelayedKill: (link) => { try { require('../../remote-machine-catalog').fetchCatalog(link.machineInstanceId); } catch { /* expected: ditto — the kill already crossed; the refresh is best effort */ } },
    catalogTimeoutMs: S.CATALOG_TIMEOUT_MS,
    // the helper's DI — the ONE `list` send site and the catalog refcount the idle close reads.
    sendCatalogList: (link, d) => _sendUpstream(link, { type: 'list' }, d),
    holdCatalogUser: (link, d) => { link.catalogUsers = (Number(link.catalogUsers) || 0) + 1; _clearIdleClose(link, d); },
    releaseCatalogUser: (link, d) => {
      link.catalogUsers = Math.max(0, (Number(link.catalogUsers) || 0) - 1);
      _maybeScheduleIdleClose(link, d);
    },
    // the report path for a relayed frame a hub viewer did not get. Forwards to
    // whatever lib/ws/terminal-attach.js's configure() installed via setDiagnosticsSink(); a hub with
    // no sink records nothing but still counts (undeliveredCounters()). Tests override this dep
    // directly with `configure({ recordDiagnostic })`.
    recordDiagnostic: (sessionId, event, details) => {
      if (S._diagnosticsSink) S._diagnosticsSink(sessionId, event, details);
    },
    log: console,
    // the one-hop refusal ledger + its throttled log line. The COUNTER is here
    // (read by `hopRefusedCounters()`, the same shape as the undelivered / upstream-refused ledgers);
    // only the log is throttled, one line per (peer, machine) per 60 s.
    noteHopRefused: (event, deps) => _noteHopRefused(event, deps),
    idleCloseMs: S.IDLE_CLOSE_MS,
    sendUpstream: _sendUpstream, // the ONE send, handed to the view module's reassertViewOnStrayFrame
    // the idle close's own close callback, injected (lib/remote-link-usage.js never imports
    // this module back). Hoisted function declaration — safe to reference here.
    closeLink: (link) => closeLink(link), forceReconnect: (link, d2, reason) => _forceReconnect(link, d2, reason), sendFrame: (ctx, frame, d2) => S._sendFrame(ctx, frame, d2 || _d()), // the probe deadline's ONE recovery action, injected so lib/relay-upstream-health.js never requires this module back (it is at its cap; folded onto this line). `sendFrame` is the same per-viewer sender lib/remote-machine-link-input-dropped.js fans a refusal out with, and is what lib/relay-link-state.js pushes ` ` through — folded here for the cap
    heartbeatMs: HEARTBEAT_MS,
    backoffBaseMs: S.BACKOFF_BASE_MS,
    backoffCapMs: S.BACKOFF_CAP_MS,
  };
}

function _d(overrides) {
  // The production dependency object is PURE (constants + closures, no per-call state), and it is
  // built on the hot path: `interceptRelay` runs for every relayable frame of every LOCAL session
  // too (a keystroke, a resize, a frame-receipt), so re-assembling 14 properties per message would
  // tax exactly the typing lane this module must not slow down. Memoized once; a caller that passes
  // its own deps still gets a private merged object.
  if (!S._productionCache) S._productionCache = _productionDeps();
  if (!S._injected && !overrides) return S._productionCache;
  return Object.assign({}, S._productionCache, S._injected || {}, overrides || {});
}
function _onRouteChange(event) { try { S.retarget.retargetMachine(event && event.instanceId, { getDeps: _d, listLinks, dial: _dial, report: _report }); } catch (error) { _report(_d(), `route-change retarget failed: ${error && error.message}`); } } // REPORT: never escape into the emitter's microtask
function _wireRouteChange() { if (S._unsubscribeRouteChange) return; S._unsubscribeRouteChange = S.reachLinks.onRouteChange(_onRouteChange); }

function _newLink(machineId, machineName, url, kind = 'control', viewerCtx = null) {
  return {
    key: kind === 'viewer' ? S._viewerKey(machineId, viewerCtx) : machineId,
    machineInstanceId: machineId,
    machineName,
    url,
    // 'control' (key = machineId, the catalog lane) | 'viewer' (key = _viewerKey, one per
    // hub socket). `viewerCtx` is the hub ctx a viewer link delivers to; null on a control link.
    kind,
    viewerCtx,
    socket: null,
    ready: false, silentSince: 0, // ms the link last left open (0 while open never failed); see _onSocketGone
    // the LAST socket error on this connection as `{message, code}` (null when the connection never
    // errored), cleared on every dial. A viewer link that dies while its machine's control link is up reads
    // it to name the relay's refusal (`tls_refused`), so the page never has to guess why the stream failed.
    lastSocketError: null,
    closed: false,
    dialing: false,
    // 'idle' | 'credential_missing'. The latter is terminal — the link stays usable
    // in-memory (no socket, no timers) and only an explicit openLink on a hub whose env now
    // carries the token dials again.
    state: 'idle',
    attempts: 0,
    generation: 0,
    // the BOX-side socket identity the box's `hello` reports, recorded on every hello.
    // Outbound geometry frames carry THIS value (the box checks it against its own accepting socket);
    // 0 until the first hello, which is why a pre-hello geometry frame is queued (flushed with it).
    boxSocketGeneration: 0,
    pingMisses: 0,
    // The ids this link has already written a `keyframe-req`+`wake` pair for in the
    // CURRENT generation (cleared on every hello). `attach` is always written; the pair is written
    // once per id per generation, and only for ids the view marks SHOWN.
    keyframed: new Set(),
    heartbeatTimer: null,
    reconnectTimer: null,
    idleTimer: null,
    viewers: new Map(), // sessionId -> Set<ctx>
    pending: new Map(), // key -> {ctx, replyType, at}
    pendingSeq: 0,
    pendingSends: [], // frames sent while the link was still dialing (flushed on hello)
    // catalog lane: `catalogUsers` is the refcount of catalog-initiated users — it holds the
    // idle close off while a request is in flight and is released the moment the reply lands (see
    // lib/remote-link-usage.js). Adds the catalog's standing watch as ONE more user,
    // held for as long as the machine is reachable.
    catalogWaiters: new Map(), // seq -> finish(result)
    catalogSeq: 0,
    catalogUsers: 0,
    catalogWatched: false, // is the catalog's standing watch held on this link?
    lastSessions: null, // {rows, frame, at, generation, socket} — the most recent list the box sent this link
    // (box-wake-refused-by-phantom-viewers): the last full-set `view` this link
    // reconciled while it was NOT ready, replayed once on the next hello. Null until one is held.
    lastView: null,
    // inbound session-frame counters, seeded at 0 so a per-link diagnostics
    // read is always a number. sessionFrames = every `sessions`/`sessions-delta` frame this link has
    // received; emptyDeltaFrames = the subset of deltas whose upsert/remove/patch are all empty.
    sessionFrames: 0,
    emptyDeltaFrames: 0,
  };
}

/** resolve the link for `machineId` — with a `ctx`, that ctx's VIEWER link; without, the
 * machine's CONTROL link. Returns null when no such link exists.
 */
function linkFor(machineId, ctx) {
  const id = S._string(machineId, 160);
  if (ctx) return S._links.get(S._viewerKey(id, ctx)) || null;
  return S._links.get(id) || null;
}

function listLinks() {
  return [...S._links.values()];
}

/** Open (or reuse) the CONTROL link to a machine — the catalog `list`/onLinkReady lane, keyed by the
 * machine id. `machine` is a registry row or a machine instance id. Never throws: a machine that is
 * not registered / disabled / url-less yields null and the caller degrades to the existing "no
 * frames" UX. A viewing hub socket gets its OWN link via `_ensureViewerLink`.
 */
function openLink(machine, deps) {
  const d = _d(deps);
  const row = typeof machine === 'string' ? d.machineRow(S._string(machine, 160), d) : machine;
  if (!row) return null;
  const machineId = S._string(row.instanceId, 160);
  if (!machineId) return null;
  return _openKeyed(machineId, row, d, 'control', null);
}

/** the shared open/reuse body for BOTH link kinds. `key` is the Map key (machineId for a
 * control link, `_viewerKey` for a viewer link); the enabled/url/health checks and `_dial` are
 * identical for both, so only the key/kind/viewerCtx differ.
 */
function _openKeyed(key, row, d, kind, viewerCtx) {
  const machineId = S._string(row.instanceId, 160);
  if (!machineId) return null;
  const existing = S._links.get(key);
  if (existing && !existing.closed) {
    // a link parked on a missing credential is retried by the NEXT acquire — that is the
    // "hub restarted with CTM_SYNC_PEER_TOKEN set" path, and it is the only thing that can clear
    // the state, because nothing here polls. The state is deliberately NOT reset first: `_dial`
    // reads `credential_missing` as "already reported", so a hub that still has no credential
    // re-dials on each acquire without logging the same line again (and a successful dial clears it).
    if (existing.state === 'credential_missing') _dial(existing, d);
    return existing;
  }
  if (!row.enabled) return null;
  const url = S._string(row.url, 1000);
  if (!url) return null;
  if (S._string(row.health, 40) === 'unreachable') return null;
  const _lineage = `${S._string(d.env && d.env.CTM_INSTANCE_TAG, 120) || 'local'}:${machineId}:${S._BOOT_NONCE}:${++S._relayInputLinkSerial}`; const link = _newLink(machineId, S._string(row.displayName, 200), url, kind, viewerCtx); link.inputLedger = S.relayInputReplayEnabled(d.env) && S.health.probeEnabled(d.env) ? S.createRelayInputLedger({ lineage: _lineage, now: () => d.now(), monoNow: () => (typeof d.monoNow === 'function' ? d.monoNow() : performance.now()), runIdPrefix: `${S._BOOT_NONCE}:${machineId}`, onRefuse: (entries, reason) => { for (const e of entries) { S._routeInputDropped(link, { type: 'input-dropped', id: e.sessionId, reason }, d); S.health.noteUpstreamDrop(link, e.sessionId, 'input', reason, d); } S.linkState.noteRefusal(link, entries.length, reason, d); }, onEvent: (kind, sessionId, n, reason) => S.relayInputRollup.noteRelayInputRollup(d, { side: 'hub', machine: machineId, lineage: _lineage, sessionId, kind, n, reason }) }) : null; // one ledger per link; off when the replay flag is '0' or the probe is off. A refusal reaches every viewing socket as the existing coalesced `input-dropped` + a relay-upstream-drop record. The ledger's `onEvent` deltas feed the per-(link, session)-minute `relay-input-rollup` row through the same `d.recordDiagnostic` sink.
  S._links.set(key, link);
  _dial(link, d);
  return link;
}

function _dial(link, d) {
  if (link.closed || link.dialing || link.ready) return;
  // a NEW connection is a new catalog lifetime — the lane finishes (hold + deadline) whatever
  // the previous one still owed before this dial takes the link over.
  S._catalogLane.noteConnectionGone(link, d);
  S.retarget.refreshDialUrl(link, d); // moved to lib/remote-machine-link-retarget.js (this file is at its cap), same behaviour, same call site
  if (S.retarget.awaitingUplink(link, d, _dial)) return; // the last route that worked was this machine's uplink — wait for it instead of dialling a route already known dead (no socket constructed)
  link.dialing = true;
  // the target instance id rides the dial, so
  // `buildPeerControlHeaders` can pick the GRANT credential when a live reach link exists for this
  // machine (B dials H through the egress port). Without it the dial presents the pool bearer and
  // H's reach ingress — which admits only `ctmreach1_` — refuses the upgrade. For a non-reach
  // machine the id only narrows the pool-vs-env choice, which is what every other dial lane
  // already does.
  const dial = S.remoteMachineCreate.preparePeerDial(link.url, { ...d, machineName: link.machineName, instanceId: link.machineInstanceId, linkKind: link.kind });
  if (!dial.ok) {
    link.dialing = false;
    // a missing peer credential is a CONFIGURATION error, not a transient one. The
    // token is read from process.env on every call and env changes only on restart, so a retry
    // would fail identically forever — one report, then a terminal state, no reconnect timer.
    // `openLink` re-dials from that state, which is what a hub restarted WITH the credential needs.
    if (dial.code === S.remoteMachineCreate.PEER_CREDENTIAL_MISSING) {
      if (link.state !== 'credential_missing') {
        link.state = 'credential_missing';
        _report(d, `link ${link.machineInstanceId}: ${dial.error}`);
      }
      return;
    }
    _report(d, `link ${link.machineInstanceId}: ${dial.error}`);
    _scheduleReconnect(link, d);
    return;
  }
  link.state = 'idle'; link.openedAt = d.now(); link.lastSocketError = null; // the link AGE the stall/close lines report = this connection, not the Map entry; this connection has not errored YET — a failure is remembered per-connection, never carried over from the last one
  const generation = link.generation + 1;
  link.generation = generation;
  let socket = null;
  try {
    socket = new dial.WebSocketImpl(dial.url, { headers: dial.headers, ...(dial.wsOptions || {}) });
  } catch (error) {
    link.dialing = false;
    _report(d, `link ${link.machineInstanceId}: connect failed: ${error?.message || error}`);
    _scheduleReconnect(link, d);
    return;
  }
  link.socket = socket;
  const isCurrent = () => link.generation === generation && !link.closed;
  socket.on('message', (raw) => { if (isCurrent()) _onUpstreamFrame(link, raw, d); });
  socket.on('pong', (data) => { if (isCurrent()) { link.pingMisses = 0; S.health.notePong(link, d, data); } }); // link-quality: the pong's payload tells the adaptive probe's pong from a heartbeat's. The probe shares the pong handler
  socket.on('error', (error) => { if (isCurrent()) { link.lastSocketError = { message: String((error && error.message) || error || ''), code: String((error && error.code) || '') }; _report(d, `link ${link.machineInstanceId}: socket error: ${error?.message || error}`); } }); // remember WHY this socket died, so the close that follows can name a relay that refused the NEW connection (a viewer link dying while the control link is up) instead of blaming the machine
  // the close CODE and REASON are the box's second planned-restart announcement — the
  // box closes a planned restart with 1012/'CTM restart' and a real shutdown with 'CTM shutdown'
  // (server.js:53335), so the reason is load-bearing and must not be discarded here.
  socket.on('close', (code, reason) => { if (isCurrent()) _onSocketGone(link, d, { code, reason: String(reason || '') }); });
}

function _onSocketGone(link, d, close = {}) {
  link.socket = null; S.health.clearProbe(link, d); S.lqWiring.noteSocketGone(link, d); S.health.logLinkClose(link, S._string(close.reason, 120) || (close.code != null ? `code=${close.code}` : 'socket-gone'), d); // + the socket really went away — drop the probe without firing, and log the close the logs never had
  link.ready = false;
  link.dialing = false;
  _stopHeartbeat(link, d);
  // the reply this request was waiting for can no longer arrive on THIS socket, so the
  // caller is told now (releasing its catalog user) instead of at its own deadline.
  S._catalogLane.noteConnectionGone(link, d);
  // only the PLANNED restart is a health verdict; a 1006 drop or a 'CTM shutdown'
  // close is ordinary silence and stays the probe walk's business.
  if (close.code === 1012 && close.reason === 'CTM restart') _noteHealth(link, 'notePlannedRestart', { source: 'close-1012' }, d);
  S.noteOwnerAskLinkDown(link); // a DROPPED control link marks its machine's owner-ask set stale; the snapshot on the next link (sendTo) clears it
  if (link.closed) return; if (!(close.code === 1012 && close.reason === 'CTM restart')) { const now = d.now(); if (!(link.silentSince > 0)) link.silentSince = now; const silentForMs = Math.max(0, now - link.silentSince); const stream = S.linkState.viewerStreamState(link, listLinks()); S.linkState.noteState(link, stream ? { state: stream.state, silentForMs, cause: stream.cause } : { state: S.linkState.LINK_STATE.SILENT, silentForMs }, d); } // `link.silentSince` is stamped ONCE, on the first loss after an open (the hello clears it), so every later failed dial pushes the time since the link LEFT open instead of resetting the chip to 0s; it is also the "no dial success since silent" fact machineLinkDown reads for the fail-fast. The socket is GONE, so the probe died with it one line above and its 4 s deadline can never fire — a killed box (dev CTM stopped, cable pulled) reaches the page ONLY here. Push the link's state now: the unconfirmed keys stay HELD, so the composer says "lost Ns · M keys held" instead of the owner guessing. A PLANNED restart (1012 `CTM restart`) is ordinary and brief, so it is not news. A VIEWER link that dies while its machine's CONTROL link is still READY is not a machine outage — `viewerStreamState` moves it to `stream_unavailable` (carrying the relay's own refusal reason when the socket error names one) so the page never paints "<machine> not responding" for a hub that is up; every other link keeps SILENT here.
  _scheduleReconnect(link, d);
}

/** tell the registry about a verdict the BOX itself announced — the planned restart
 * (`notePlannedRestart`) and the `hello` that ends it (`notePlannedRestartEnded`). Both go through
 * the module's dependency seam (exactly like `d.machineRow`), so a pure unit test injects a spy
 * instead of loading the registry; a rejection or a sync throw is REPORTed.: the returned
 * promise always settles, so `_onHello` can wait for the note before it seeds the catalog.
 */
function _noteHealth(link, depName, opts, d) {
  const failed = (error) => { _report(d, `link ${link.machineInstanceId}: ${depName} note failed: ${error?.message || error}`); };
  try {
    const pending = d[depName](link.machineInstanceId, opts);
    return pending && typeof pending.catch === 'function' ? pending.catch(failed) : Promise.resolve();
  } catch (error) {
    failed(error); // REPORT: a sync throw must not escape into a handshake that just came back
    return Promise.resolve();
  }
}

function _scheduleReconnect(link, d) {
  if (link.closed || link.reconnectTimer) return;
  S.lqWiring.noteRetry(link, d); const delay = S.backoffDelayMs(link.attempts, d); // link-quality: a redial with no hello since the last dial is a failed dial (tier down), and a link that stayed open 10 s resets the ladder here
  link.attempts += 1;
  const timer = d.setTimeoutFn(() => {
    link.reconnectTimer = null;
    if (!link.closed) _dial(link, d);
  }, delay);
  if (timer && typeof timer.unref === 'function') timer.unref();
  link.reconnectTimer = timer;
}

function _startHeartbeat(link, d) {
  _stopHeartbeat(link, d);
  const every = Number(d.heartbeatMs || HEARTBEAT_MS) || HEARTBEAT_MS;
  const timer = d.setIntervalFn(() => heartbeatTick(link, d), every);
  if (timer && typeof timer.unref === 'function') timer.unref();
  link.heartbeatTimer = timer;
}

function _stopHeartbeat(link, d) {
  if (link.heartbeatTimer) {
    try { d.clearIntervalFn(link.heartbeatTimer); } catch { /* expected: the injected interval is already cleared */ }
    link.heartbeatTimer = null;
  }
}

/**
 * One liveness tick. Exposed (and driven by the injected interval) so a test can prove the
 * "two missed pings -> reconnect" rule with mock timers and no real sleep.
 */
function heartbeatTick(link, deps) {
  const d = _d(deps);
  if (link.closed || !link.ready || !link.socket) return;
  // A transport still RECEIVING bytes is alive even when no complete frame and no pong
  // land this tick — a 4 MiB frame in flight is the case that used to look dead. Treated exactly
  // like a pong (line 260), so it clears the miss count before the miss rule below reads it.
  if (S.lqWiring.noteByteProgress(link, d)) link.pingMisses = 0; if (S.lqWiring.onHeartbeat(link, d, _forceReconnect)) return; // link-quality: 45 s with no inbound frame AND no pong is dead (reason 'inbound-dead'), checked before the unchanged ping-miss rule
  if (link.pingMisses >= PING_MISS_LIMIT) {
    _report(d, `link ${link.machineInstanceId}: ${link.pingMisses} missed pings — reconnecting`);
    _forceReconnect(link, d, 'missed-pings');
    return;
  }
  link.pingMisses += 1;
  try { link.socket.ping?.(); } catch { /* expected: the socket died between the ready check and the ping */ }
}

function _forceReconnect(link, d, reason) {
  const socket = link.socket;
  S.relaySocketRetirement.retireLinkSocket(link); // abandoning this socket -- the next dial names it (see lib/relay-socket-retirement.js)
  // Bump the generation FIRST: the close/error handlers of the socket we are abandoning must not
  // schedule a second reconnect for the same dead connection.
  link.generation += 1; S.health.clearProbe(link, d); S.lqWiring.noteReconnect(link, reason, d); S.health.logLinkReconnect(link, reason || 'forced', d); // + the probe dies with THIS generation and the reconnect names its reason. The input ledger is deliberately NOT touched here — an ABANDONED socket keeps its unconfirmed entries for replay on the next hello; only a DESTROYED link (closeLink) refuses them
  link.socket = null;
  link.ready = false;
  link.dialing = false; if (!(link.silentSince > 0)) link.silentSince = d.now(); if (link.inputLedger) link.inputLedger.openRun(); // an abandoned socket is the link leaving open too — the silent clock starts here, not at the next failed dial. The link left the healthy state — open the held run (idempotent) so every frame stamped from here until the next OPEN noteState is a member of one run
  _stopHeartbeat(link, d);
  S._catalogLane.noteConnectionGone(link, d); // the catalog request dies with the socket that owed the reply
  try { socket?.terminate?.(); } catch { /* expected: the abandoned socket is already gone */ }
  if (!link.closed) _scheduleReconnect(link, d);
}

//
// Upstream (box -> hub)
//

function _onUpstreamFrame(link, raw, d) { link.lastInboundAt = d.now(); S.lqWiring.noteInbound(link, raw, d); // link-quality: bytes read are liveness (and feed the tier). The stall record's `sinceInboundMs` — box -> hub frames still flowing are liveness, so a stall must not read as "the session is alive"
  let frame = null;
  try {
    frame = JSON.parse(raw.toString());
  } catch {
    return; // expected: a binary/non-JSON frame on this lane is not a relayable protocol frame
  }
  if (!frame || typeof frame !== 'object') return;
  S.peerWire.noteEncodedFrame(link.machineInstanceId, 'received', frame.type, raw); // the exact bytes received, classified by the already-parsed type — never re-serialized
  if (S.RELAYED_CONTENT_FRAME_TYPES.has(frame.type)) { S.relayDiag.noteFrameArrived(frame, d.now()); S.relayTypingRollup.noteRelayedFrameMeta(d, link.machineInstanceId, S._frameSessionId(frame), frame); } // arrival stamp + the box's frame meta (boxMeta) is the one carrier of the box's load/offsets — no new socket message. No-op when the frame carries no boxMeta (the common case while the ≤ 1 Hz cap is not due).

  if (frame.type === 'hello') {
    _onHello(link, frame, d);
    return;
  }
  if (frame.type === 'sessions' || frame.type === 'sessions-delta') {
    // the box's session list — the reply to our catalog `list` request, and a frame the box
    // BROADCASTS on every session-list change. It names no single session, so it is recorded for the
    // catalog and settled to any waiter; never fanned out to a hub browser (the hub builds its own).
    // count this link's inbound session frames and how many of its
    // deltas change nothing (`upsert`/`remove`/`patch` all empty — the delta wire shape omits `patch`
    // when it is empty, see lib/broadcast-serialize.js `_deltaJson`). Additive counters only; EVERY
    // frame still reaches resolveLinkFrame below, unchanged — the ratio just tells us whether a no-op
    // skip is worth building. Exposed per link (the /api/diagnostics/event-loop body is built in
    // server/parts/59-api-diagnostics-2.js, outside this change's files).
    link.sessionFrames = (Number(link.sessionFrames) || 0) + 1;
    if (frame.type === 'sessions-delta'
      && !(frame.upsert || []).length && !(frame.remove || []).length && !(frame.patch || []).length) {
      link.emptyDeltaFrames = (Number(link.emptyDeltaFrames) || 0) + 1;
    }
    // resolveLinkFrame turns a delta back into the FULL row set (asking for a `list` on a gap).
    { const f = require('../../session-list-delta').resolveLinkFrame(link, frame, (m) => S._catalogLane.sendAdapterFrame(link, m, d)); if (f) S._catalogLane.deliverSessionList(link, f, d, { delta: frame.type === 'sessions-delta' }); }
    return;
  }
  if (frame.type === 'server-restarting') {
    // the box announces a planned restart on every WS client (server.js:46533),
    // and this link is one. The frame names no session and is NOT relayed to any browser — it is a
    // health VERDICT, so it goes to the registry and the frame stops here.
    _noteHealth(link, 'notePlannedRestart', { source: 'frame' }, d);
    return;
  }
  if (S.routeSink(link, frame)) return; // (Review push) + (owner-asks): the two session-less per-machine HINTs, routed beside this file for its cap
  if (frame.type === 'terminal-protocol-incompatible') {
    _report(d, `link ${link.machineInstanceId}: box refused the protocol: ${S._string(frame.reason, 80)}`);
    _forceReconnect(link, d);
    return;
  }
  if (frame.type === 'auth-error') {
    // NO refusal on this lane is noise. The box's unrecorded
    // `client-info` / `view` verdicts hid 8 000+ refused frames since, so every one is
    // counted here (the session row has ONE emitter — `_noteUpstreamRefused` in `_routeAuthError`);
    // the verdict that NAMES a relayed type is still routed to its socket.
    S.relayDiag.noteRefusedFrame(link, frame, d);
    _routeAuthError(link, frame, d);
    return;
  }
  if (frame.type === 'hub-bridge-request') {
    // the box -> hub request
    // lane. The BOX asks the hub that dialled it to run an op; the reply rides the SAME CONTROL
    // socket. Route BEFORE the session-frame branches: the frame names no session and is not a
    // relay frame. `handleRequest` never throws and never rejects, and it writes EXACTLY ONE
    // response through the upstream send (`_sendUpstream`) — never a local run .
    //
    // hold the link for `bridge` BEFORE the call and release in a
    // `finally`, so a sync throw cannot leak the hold and an `ambient` release during the op cannot
    // close the socket under a command that is still running.
    const release = holdPurpose(link, 'bridge', d);
    const done = () => { if (release) release(); };
    try {
      const hubBridge = require('../../hub-bridge');
      const pending = hubBridge.handleRequest(link, frame, (reply) => _sendUpstream(link, reply, d));
      if (pending && typeof pending.catch === 'function') {
        pending.catch((error) => _report(d, `link ${link.machineInstanceId}: hub-bridge failed: ${error?.message || error}`))
          .finally(done);
      } else done();
    } catch (error) {
      _report(d, `link ${link.machineInstanceId}: hub-bridge failed: ${error?.message || error}`);
      done();
    }
    return;
  }

  const sessionId = S._frameSessionId(frame);
  if (!sessionId) {
    // an upstream frame that still names no session is reported once per
    // (link, type) rather than vanishing — this exact silent `return` hid the conversation-updated
    // drop for four minutes of live traffic.
    _reportUnroutedOnce(link, frame.type, d);
    return;
  }
  if (frame.type === 'input-dropped' && frame.relayInput) { const freed = link.inputLedger && typeof link.inputLedger.refuseSeq === 'function' ? link.inputLedger.refuseSeq(Number(frame.relayInput.seq), S._string(frame.reason, 40) || 'relay_superseded') : false; if (!freed) S._routeInputDropped(link, frame, d); return; } /* a box's `input-dropped` verdict for a HELD (relayInput.seq) frame is a REFUSAL, not a session frame — free exactly that seq from the ledger (never counted confirmed). The RELAY'S OWN onRefuse already calls _routeInputDropped (+ linkState.noteRefusal) for the freed entry, so routing here too would route TWICE; the direct call is only for the no-op case (ledger off, or seq already freed) where the viewer would otherwise never learn its key was not applied. It is NOT fanned out verbatim to co-viewers (not in REPLY_TYPES), and it precedes _routeReplyToOrigin so it never reaches _fanout. */ if (_routeReplyToOrigin(link, frame, sessionId, d)) return;
  _fanout(link, frame, sessionId, d);
}

/** is this link a REACH leg — the session plane only? True iff lib/reach-links.js holds a
 * LIVE link for the machine this link dials AND that link is a GRANT link — the same map
 * `buildPeerControlHeaders` reads to pick the credential, so the two can never disagree about which
 * legs are reach. Required lazily and guarded: a machine with no link store (every non-reach install,
 * every pre-boot dial, every unit test) is an empty-map miss.
 * A POOL link is NOT one of
 * these legs. The pool uplink carries the full machine plane, so the hub bridge (and the `hello`
 * below) is sent over it exactly as over a LAN link; only a `kind: 'grant'` link — an absent `kind`
 * included — keeps the suppression.
 */
function _isReachLink(link) {
  try {
    const live = require('../../reach-links').getLinkStore().live(S._string(link && link.machineInstanceId, 160));
    return !!live && live.kind !== 'pool';
  } catch {
    return false; // expected: no link store ⇒ this is not a reach leg
  }
}

/**
 * The box's own handshake. Both the client-info AND the re-attach of every viewed session must
 * follow it, in that order: the box's protocol gate drops a terminal-protocol frame that arrives
 * before a compatible client-info (see lib/remote-machine-create.js's dial-order note).
 */
function _onHello(link, frame, d) {
  const alreadyReady = link.ready;
  link.ready = true; link.silentSince = 0; S.relayLinkRtt.noteLinkOpen(link.machineInstanceId, d); // a successful dial ends the silent run, so the next loss starts the chip clock afresh. The link's up-window opens here, so linkDownMs measures ms with no open link
  link.dialing = false;
  S.retarget.noteLinkReady(link, d); // remember which transport this route was, and let the next dial wait again
  // The open line the wake census reads (a resume line minus an open line = the
  // dial's latency), carrying the attempt count the open COST before the reset below.
  if (d.log && typeof d.log.log === 'function') d.log.log(`[machine-link] open id=${link.machineInstanceId} kind=${link.kind} attempts=${Number(link.attempts) || 0}`);
  S.lqWiring.noteHello(link, d); // link-quality: the backoff resets only once the link has stayed open 10 s (flag OFF: `link.attempts = 0` here, ON SUCCESS — today's full-jitter contract)
  // the hello is the proof of life — the reachability OBSERVATION on the control link and the
  // end of a hold. The PRE-note verdict (read before the note moves it) decides if the seed below waits.
  const seedWaitsForNote = S.helloSeedWaitsForNote(d, link.machineInstanceId);
  // `frame` rides along so the note classifies this box's incarnation before
  // it ends a planned-restart hold (see lib/remote-machine-link-helpers.js `noteHelloNote`).
  const helloNote = S.noteHelloNote(d, link, { isReach: _isReachLink(link), report: (message) => _report(d, message), frame });
  // the box's `hello` carries the identity of THIS (box-side) connection — the
  // value every outbound geometry frame must present. Recorded before the pending flush below, so a
  // queued pre-hello claim goes out with this generation.
  link.boxSocketGeneration = Number(frame.socketGeneration) || 0;
  _sendUpstream(link, S.remoteMachineCreate.peerClientInfoFrame(frame, { ...S.relaySocketRetirement.clientInfoSupersedeOptions(link), relayInputLineage: link.inputLedger ? link.inputLedger.lineage : '' }), d); // name the abandoned sockets. Also name this link's ledger lineage so the box can gate relays to the current socket
  // a CONTROL link
  // identifies ITSELF to the box once per (re)connect, right after the client-info, so the box knows
  // which hub dialled it and can route a `hub-bridge-request` back down this very socket. Sent ONLY
  // on the control link (a viewer link carries one socket's session traffic, never the lane), and
  // only when this process has an identity to name — `controlHelloFrame()` returns null pre-boot.
  //
  // a REACH link carries the session plane only, never the hub
  // bridge. It is not sent at all — H would refuse the untagged `hub-bridge-hello` with
  // `reach_not_allowed`, and its guard exists only so a frame from an older B is ignored.
  // A POOL uplink is NOT that link: it carries the full machine plane, so the hello IS sent
  // — `_isReachLink` is false for it.
  // the hello (now with the member roster) and its re-send on a registry change.
  if (link.kind === 'control' && !_isReachLink(link)) {
    require('../../hub-bridge-hello-refresh').onControlHello(link, { send: (l, frame) => _sendUpstream(l, frame, d),
      report: (message) => _report(d, message), isReach: _isReachLink, links: () => [...S._links.values()] });
  }
  // Re-attach AFTER the client-info above: the box's protocol gate drops a terminal-protocol frame
  // that arrives before a compatible client-info (the dial-order rule the create lane learned).
  link.pingMisses = 0;
  link.keyframed = new Set(); // a new link generation writes each id's keyframe-req+wake pair again — once
  _startHeartbeat(link, d);
  for (const sessionId of link.viewers.keys()) _attachUpstream(link, sessionId, d, alreadyReady ? 'link-reconnect' : 'link-ready');
  // a full-set `view` reconciled while this link was still dialing is replayed HERE (after the
  // client-info above, same protocol gate as every other upstream frame). Without it the box kept the
  // PREVIOUS declaration — and park kept reading the hub's stale active-tab — until the next tab change.
  if (link.lastView) { if (_sendUpstream(link, link.lastView, d)) S.relayDiag.noteViewReconcile('replayedOnHello'); }
  // a catalog `list` requested while the link was still dialing is flushed HERE, after the
  // client-info above — the box's protocol gate drops a terminal-protocol frame that arrives first.
  // the hop rewrite is applied at FLUSH time (not enqueue time), so a geometry frame
  // queued before this hello carries the generation the hello just reported.
  link.boxRelayInputDedupe = frame.relayInputDedupe === 1; link.boxRelayHeldOrder = frame.relayHeldOrder === 1; if (link.inputLedger) { if (link.boxRelayInputDedupe) { for (const f of link.inputLedger.takeReplay()) _sendUpstream(link, S._toBoxHop(link, f), d); } else link.inputLedger.refuseAll('relay_box_no_dedupe'); } for (const queued of link.pendingSends.splice(0)) { // the UNCONFIRMED relayed inputs replay FIRST, in seq order — a replayed frame carries a LOWER seq than any frame queued while this link was dialing, and the box's hwm dedupe drops a lower seq that arrives after a higher one. A box whose hello lacks `relayInputDedupe: 1` gets its held entries refused instead of duplicated.
    _sendUpstream(link, S._toBoxHop(link, queued), d);
    if (queued?.type === 'submit-prompt') S.relaySubmit.logRelaySubmit(d.log, { outcome: 'flushed', reason: '', msg: queued, link, now: d.now() });
  } if (!link.inputLedger || link.inputLedger.stats().held === 0) S.linkState.noteState(link, { state: S.linkState.LINK_STATE.OPEN }, d); // a hello leaving NOTHING unconfirmed means the link is open again — with entries still held the state stays 'silent' until a pong confirms them (that pong clears it).
  // A catalog request that was queued while this link was dialing sends its `list` HERE, so this
  // hello has already asked the box for its list — skip the refresh hook below rather than paying a
  // second identical round-trip on the same connection.
  const catalogAsked = S._catalogLane.flushPendingList(link, d);
  // "on link (re)connect" is one of the catalog's refresh triggers. Injected (not
  // required) so this module never has to depend on the catalog module it feeds.
  // only the CONTROL link seeds. A refused seed says why (lane-owned line).
  const seedCatalog = () => {
    if (link.kind !== 'control') return; // a viewer link never seeds (its kind is on the open line)
    if (catalogAsked) { S._catalogLane.noteSeedSkipped(link, d, 'catalog_asked'); return; }
    try { d.onLinkReady(link); } catch { /* expected: a catalog hook fault must not break the link */ }
  };
  // a seed whose gate would read a NOT-yet-`reachable` verdict waits for the note above to settle.
  if (seedWaitsForNote) void helloNote.then(seedCatalog); else seedCatalog();
  // a (re)connected box asks for one Review refresh per machine per hello.
  S.reviewSink.noteReviewReconnect(link.machineInstanceId);
}

// the viewer-link OPEN also WAKES a
// `deferred` session on the box — the third frame of the bundle below. The bundle and its rationale live in the helpers module
// (`upstreamAttachFrames`), beside the type vocabulary they are built from; this file is at its 1500-line cap.
function _attachUpstream(link, sessionId, d, reason) {
  // Every declared id gets `attach`, but `keyframe-req`+`wake` go ONLY to an id the
  // link's current view marks SHOWN (and only once per generation). On a (re)connect the re-attach
  // loop below therefore writes keyframes for the shown window, not for all 64 declared ids.
  const shown = _isShown(link, sessionId);
  if (shown) _keyframedSet(link).add(sessionId);
  return S.upstreamAttachFrames(sessionId, reason)
    .filter((frame) => shown || frame.type === 'attach')
    .every((frame) => _sendUpstream(link, frame, d));
}

/** Is `sessionId` in this link's CURRENT view's shown set? A view that names no
 * `shownIds` declares every id it names as shown (the earlier full-set shape), so absence is "shown". */
function _isShown(link, sessionId) {
  const view = link && link.lastView;
  const shown = view && Array.isArray(view.shownIds) ? view.shownIds : null;
  return shown ? shown.includes(sessionId) : true;
}

/** The per-generation set of ids already given a keyframe-req+wake pair. A link built
 * before this field existed (a hand-made fixture) grows it lazily. */
function _keyframedSet(link) {
  if (!(link.keyframed instanceof Set)) link.keyframed = new Set();
  return link.keyframed;
}

/** A declared id this view just made SHOWN gets its `keyframe-req`+`wake` now — exactly
 * once per generation. A first viewer already emitted the pair inside `viewSession`/_attachUpstream,
 * so this only fires for an id that already had viewers (or was declared while hidden). */
function _keyframeShownDeclared(link, keep, d) {
  if (!link || !link.ready) return;
  const keyframed = _keyframedSet(link);
  for (const id of keep) {
    if (keyframed.has(id) || !_isShown(link, id)) continue;
    keyframed.add(id);
    for (const frame of S.upstreamAttachFrames(id, 'hub-view')) if (frame.type !== 'attach') _sendUpstream(link, frame, d);
  }
}

/** The ONE raw send site for this module's upstream lane (the peer socket, not a hub browser). */
function _sendUpstream(link, frame, d) {
  if (!link || !link.socket || !link.ready) return false;
  try {
    const encoded = JSON.stringify(link.inputLedger ? link.inputLedger.prepare(frame, link.boxRelayHeldOrder) : frame); // the ONE write site records every relayed `input` frame (with `relayInput:{lineage,seq}`) so it can be replayed; a replayed frame keeps its seq (stamp never re-stamps). `prepare` also ADDS held/heldRunId/ageMs/rttMs to the copy on the wire, but ONLY toward a box whose hello carried `relayHeldOrder: 1` AND only for a frame stamped inside the current held run (a healthy-link keystroke and an older box take the byte-identical envelope)
    link.socket.send(encoded); S.peerWire.noteEncodedFrame(link.machineInstanceId, 'sent', frame && frame.type, encoded); S.health.noteUpstreamWrite(link, frame, d); // the ONLY place a page -> box frame is written, so the ONLY place a probe can be armed
    return true;
  } catch (error) {
    _report(d, `link ${link.machineInstanceId}: send failed: ${error?.message || error}`);
    return false;
  }
}

/** the relayed-submit seam bound to THIS call's deps (log/now/sendFrame). */
function _submitIo(d) { return { sendFrame: (ctx, frame) => S._sendFrame(ctx, frame, d), log: d.log, now: d.now() }; }
/** drop the just-remembered route and answer the browser; returns false (not relayed). */
function _failSubmit(link, sessionId, msg, ctx, reason, d) {
  const key = S._pendingKey(sessionId, msg);
  if (key) link.pending.delete(key);
  S.relaySubmit.answerSubmitRelayFailure(ctx, msg, reason, { ..._submitIo(d), link });
  return false;
}

/**
 * The box's `auth-error` verdict on a relayed frame names the message type it refused.
 * Deliver it to the originating socket; a verdict naming NO type identifies no frame and is ignored.
 */
function _routeAuthError(link, frame, d) {
  const messageType = S._string(frame.messageType, 40);
  if (!messageType) return;
  const entry = S._takePending(link, (e) => e.requestType === messageType);
  if (entry) {
    // the browser has NO `auth-error` consumer, so a box refusal of a
    // relayed submit-prompt becomes the status vocabulary it already understands; every other
    // request type keeps the raw frame byte-for-byte.
    if (messageType === 'submit-prompt') {
      const msg = entry.msg || { type: 'submit-prompt', id: entry.sessionId, clientMessageId: entry.clientMessageId };
      S.relaySubmit.logRelaySubmit(d.log, { outcome: 'refused', reason: 'relay_refused', msg, link, now: d.now() });
      S._sendFrame(entry.ctx, S.relaySubmit.relaySubmitStatus(msg, 'relay_refused', { code: S._string(frame.code || frame.error, 40), retryable: false, recoveryAction: 'review' }), d);
      return;
    }
    S._sendFrame(entry.ctx, frame, d);
    return;
  }
  // a refused relayed `input` reaches every viewer of that session as ONE coalesced `input-dropped` per (session, socket) per second — behaviour + rationale live in lib/remote-machine-link-input-dropped.js (this file is at its 1500-line cap).
  if (messageType === 'input') { S._routeInputDropped(link, frame, d); S.linkState.noteRefusal(link, 1, S._string(frame.reason || frame.code || frame.error, 40) || 'rate_limited', d); } // + and count EVERY refusal below, whatever type it NAMES (`RELAY_TYPES.has` was the blind spot). The same refusal also moves the page's persistent "M keys not delivered" count — a box refusal the input ledger never saw
  if (messageType) S._noteUpstreamRefused(link, frame, messageType, d);
}

/**
 * Route a reply frame to the ORIGINATING hub socket only: matched by the ORIGINAL
 * `clientMessageId` first (— the id the browser minted, forwarded verbatim), then by the
 * request/response type pair.
 */
function _routeReplyToOrigin(link, frame, sessionId, d) {
  if (!S.REPLY_TYPES.has(frame.type)) return false;
  // a resume
  // choice result is correlated by the `requestId` the browser minted and the box echoed — never by
  // "oldest pending entry of this reply type" — because two viewers of ONE mirror session can have
  // their choices in flight at once and the box may complete them out of order. An identified result
  // that matches no pending request belongs to nobody: it is CONSUMED here (`return true`) so
  // `_onUpstreamFrame` never fans it out to co-viewers who did not ask for it.
  if (frame.type === 'resume-prompt-result') {
    const requestId = S._string(frame.requestId, 200);
    if (requestId) {
      const entry = S._takePending(link, (e) => e.sessionId === sessionId
        && e.replyType === frame.type && e.requestId === requestId);
      if (entry) S._sendFrame(entry.ctx, frame, d);
      return true;
    }
    // A result carrying no requestId keeps the legacy clientMessageId/type fallback below.
  }
  const clientMessageId = S._string(frame.clientMessageId, 200);
  // a `submit-prompt` gets SEVERAL `submit-prompt-status` frames for one
  // clientMessageId — `accepted` (sometimes many, with a reason) and then one terminal
  // `sent` | `needs_attention` | `blocked` | `failed`. The route must therefore survive every
  // NON-terminal frame; releasing on the first `accepted` meant a socket that submitted without
  // viewing (no viewer entry on this link) never saw the terminal status. Every other reply type
  // keeps the release-on-first-reply contract (options = {}).
  const pendingOptions = frame.type === 'submit-prompt-status'
    ? { keep: !S.SUBMIT_TERMINAL_STATUSES.has(String(frame.status || '')), now: d.now() }
    : {};
  const entry = (clientMessageId
    ? S._takePending(link, (e) => e.sessionId === sessionId && e.clientMessageId === clientMessageId, pendingOptions)
    : null)
    || S._takePending(link, (e) => e.sessionId === sessionId && e.replyType === frame.type, pendingOptions);
  if (!entry) return false;
  S._sendFrame(entry.ctx, frame, d);
  return true;
}

/** deliver one box content frame straight to the viewer's hub socket through
 * `sendFrame` — the SAME no-admission primitive server.js's local frame channel uses. A viewer
 * whose socket is gone (or whose write throws) did not get this frame, so it is counted 
 * and THAT viewer's link is closed: the box detaches that delivery and the socket's own
 * reconnect re-attaches + re-bootstraps. No other viewer is affected.
 * Both content frame types (`frame`, `frame-v2`) take this direct path. A
 * `frame-v2` is projected to v1 for a hub socket that did not negotiate v2 — per-HOP versioning,
 * the hub speaks v2 to the box on its own behalf and v1 to a V1 viewer. The projection runs
 * WITHOUT validation for a V2 socket (verbatim; the browser validates), and a projection THROW
 * counts as `projection-error` and skips just that frame for that viewer — the link stays OPEN,
 * matching the box's own fan-out.
 */
function _deliverFrameDirect(ctx, frame, link, d) {
  if (!ctx || !ctx.ws || ctx.ws.readyState !== 1) {
    S._noteUndelivered(ctx, frame, 'socket-not-open', d);
    closeLink(link, d);
    return;
  }
  let payload = frame;
  if (frame.type === 'frame-v2' && ctx.ws.frameProtocol !== S.FRAME_PROTOCOL_V2) {
    try {
      // NARROW the v2 frame to what this v1 socket understands. The v2 projection is the
      // step that VALIDATES the authority (projectFrameForProtocol's v1 branch is a pure
      // field-strip and refuses nothing on its own), so a malformed frame-v2 is skipped here for
      // THIS viewer instead of being handed down half-understood.
      payload = S.projectFrameForProtocol(S.projectFrameForProtocol(frame, S.FRAME_PROTOCOL_V2), S.FRAME_PROTOCOL_V1);
    } catch {
      // expected: a v2 frame this hub cannot project (invalid authority) is skipped for THIS viewer
      // only; the counter is the contract and the link must survive .
      S._noteUndelivered(ctx, frame, 'projection-error', d);
      return;
    }
  }
  // the box stamped THIS content frame with its own per-connection
  // `socketGeneration`; rewrite it to THIS receiving hub socket's generation and keep the box value
  // as `upstreamSocketGeneration`. Applied AFTER the v1 projection (which never strips the field)
  // and BEFORE serialisation, and `relayDiag.noteFrameSend` below still reports the ORIGINAL frame.
  payload = S._toHubHop(payload, ctx);
  const raw = JSON.stringify(payload);
  S.relayDiag.noteFrameSend({ ws: ctx.ws, frame, sessionId: S._frameSessionId(frame), bytes: Buffer.byteLength(raw), now: d.now() });
  if (!S.sendFrame(ctx.ws, raw)) {
    S._noteUndelivered(ctx, frame, 'send-error', d);
    closeLink(link, d);
  }
}

function _fanout(link, frame, sessionId, d) {
  const viewers = link.viewers.get(sessionId);
  if (!viewers || viewers.size === 0) { S.reassertViewOnStrayFrame(link, frame, sessionId, d, S._sendFrame); return; } // + content is counted and re-asserts lastView (≤1 per 2 s); a terminal-bootstrap handshake reply goes to the viewer link's own page (`_sendFrame`); every other non-content type is counted by type
  // a viewer link holds just its own ctx, and a content payload (`frame` or,
  // `frame-v2`) goes straight to that socket with `sendFrame` (the local path — no hub admission),
  // projected per receiving socket inside _deliverFrameDirect.
  if (S.RELAYED_CONTENT_FRAME_TYPES.has(frame.type) && link.kind === 'viewer') {
    for (const ctx of viewers) _deliverFrameDirect(ctx, frame, link, d);
    return;
  }
  // every OTHER frame carrying `socketGeneration` (terminal-dirty, and any future type)
  // must name the RECEIVING hub socket, so it is serialized per viewer via _sendFrame. The legacy
  // geometry family is OR-ed in because its frames may carry NO field at all (server.js's
  // `terminal-geometry-owner-revoked`) — see the carve-out note in lib/remote-machine-link-helpers.js.
  // A frame with neither the field nor a geometry type falls through to the one shared serialisation.
  if (S._carriesSocketGeneration(frame) || S.GEOMETRY_INBOUND_TYPES.has(frame.type)) {
    for (const ctx of viewers) S._sendFrame(ctx, frame, d);
    return;
  }
  const payload = JSON.stringify(frame);
  for (const ctx of viewers) S._sendToCtx(ctx, payload, frame, d);
}

//
// Downstream (hub browser -> box)
//

/** install the ONCE-per-hub-socket close hook that releases every bit of this socket's
 * relay state — its own viewer links close outright, and its viewer entries on any other link drop
 * (arming the idle close). Installed from BOTH the viewing path (`viewSession`) and the forward-only
 * path (`_ensureViewerLink`): a socket that only ever relays a lifecycle/prompt frame for a mirror it
 * never viewed still owns a viewer link, and without this hook that link would outlive the socket.
 * Idempotent per socket, because the relay must not need an edit to server.js's own `ws.on('close')`.
 */
function _hookSocketClose(ctx, d) {
  if (!ctx || !ctx.ws || typeof ctx.ws.once !== 'function' || ctx.ws._remoteRelayCloseHooked) return;
  ctx.ws._remoteRelayCloseHooked = true;
  ctx.ws.once('close', () => releaseSocket(ctx, d));
}

/**
 * Register `ctx` as a viewer of `sessionId` on this link. The FIRST viewer of a session makes the
 * link attach upstream and ask for a keyframe, so the box pushes that session's frames to the link.
 *
 * @returns {boolean} true when this call was the session's first viewer
 */
function viewSession(link, sessionId, ctx, deps) {
  if (!link || link.closed) return false;
  const d = _d(deps);
  const id = S._string(sessionId, 200);
  if (!id) return false;
  S.linkUsage.releaseWarm(link, d); // hub desktop parity: a viewer arriving cancels the warm hold AND the idle close
  let viewers = link.viewers.get(id);
  const first = !viewers || viewers.size === 0;
  if (!viewers) {
    viewers = new Set();
    link.viewers.set(id, viewers);
  }
  if (ctx) {
    viewers.add(ctx);
    S.linkState.noteViewerAttached(link, ctx, d); // the ctx that JUST joined gets the link's CURRENT state/tier, so a page that kept "<box> unreachable since …" across a hub restart or socket reconnect does not wait for the next edge
    // a hub browser tab closing RELEASES its viewers (and only then arms the machine's
    // 60 s idle close) — it never closes the upstream link directly.
    _hookSocketClose(ctx, d);
  }
  if (first && link.ready) _attachUpstream(link, id, d, 'hub-view');
  return first;
}

function releaseViewer(link, sessionId, ctx, deps) {
  if (!link) return;
  const d = _d(deps);
  const viewers = link.viewers.get(S._string(sessionId, 200));
  if (!viewers) return;
  viewers.delete(ctx);
  if (viewers.size === 0) link.viewers.delete(S._string(sessionId, 200));
  S.linkUsage.idleOrWarm(link, d); // hub desktop parity: a viewer link's last viewer leaving holds `warm` 15 min (flag off: the 60 s idle)
}

/** A hub socket went away: close ITS viewer links outright, and drop it from any other link's viewers. */
function releaseSocket(ctx, deps) {
  const d = _d(deps);
  // Snapshot: closeLink mutates _links while we iterate.
  for (const link of [...S._links.values()]) {
    // a viewer link belongs to exactly ONE hub socket, so that socket going away closes
    // the link IMMEDIATELY — no 60 s idle. The box then detaches that delivery, and the socket's own
    // reconnect re-attaches + re-bootstraps. (A LIVE socket that merely stops viewing keeps the idle.)
    if (link.kind === 'viewer' && link.viewerCtx === ctx) {
      closeLink(link, d);
      continue;
    }
    for (const [sessionId, viewers] of [...link.viewers]) {
      if (viewers.delete(ctx) && viewers.size === 0) link.viewers.delete(sessionId);
    }
    _maybeScheduleIdleClose(link, d);
  }
}

// the implementation MOVED to lib/remote-link-usage.js (DI: `d.closeLink`, `d.idleCloseMs`,
// `d.setTimeoutFn`/`d.clearTimeoutFn`); these wrappers keep every existing call site unchanged.
function _maybeScheduleIdleClose(link, d) {
  S.linkUsage.maybeScheduleIdleClose(link, d);
}

function _clearIdleClose(link, d) {
  S.linkUsage.clearIdleClose(link, d);
}

/** purpose holds: hold the link for a NAMED purpose — `ambient` (the mesh's
 * coordinator interest) or `bridge` (a box→hub op in flight) — and release it with the returned
 * IDEMPOTENT closure. Holding cancels the idle close; the release arms the original 60 s idle only
 * when EVERY user has gone, releases only ITS OWN hold, never closes the socket and never touches
 * `socketGeneration`.
 */
function holdPurpose(link, purpose, deps) {
  return S.linkUsage.holdPurpose(link, purpose, _d(deps));
}

function releaseLinkPurpose(release, deps) {
  void deps;
  return typeof release === 'function' ? release() : false;
}

/** Diagnostics/tests: the purpose names currently held on this link, sorted. */
function heldPurposes(link) {
  return S.linkUsage.heldPurposes(link);
}

/** Carry one hub-browser frame to the box, VERBATIM. A request that can produce a reply is remembered so the reply
 * can be routed back to the originating socket only.
 * While the link is down this drops the frame (and returns false): hub browsers already show the
 * existing reconnect/stale UX for a session that stops producing frames, and owns any UI
 * beyond that. The box is the authority. On the WRITE path an `input` frame IS
 * recorded (`_sendUpstream` stamps it into the link's ledger; `_onHello` replays the unconfirmed ones).
 */
function forward(link, msg, ctx, deps) {
  if (!link || link.closed) {
    if (msg?.type === 'kill') console.warn(`[kill-drop] site=relay-link-closed id=${S.sessionIdsOf(msg)[0] || ''}`);
    S.relaySubmit.answerSubmitRelayFailure(ctx, msg, 'relay_link_closed', { ..._submitIo(_d(deps)), link }); S.health.noteUpstreamDrop(link, S._string(msg && (msg.id || msg.sessionId), 200), msg && msg.type, 'link-closed', _d(deps)); // a closed link was one of the four wordless exits
    return false;
  }
  const d = _d(deps);
  const sessionId = S.sessionIdsOf(msg)[0] || '';
  msg = S.attachOriginStamp(msg, ctx, d); S._rememberPending(link, sessionId, msg, ctx, d); // stamped BEFORE the ready branch, so the ready send, the dialing queue and its hello flush all carry it
  if (!link.ready) {
    // a lifecycle frame can be the FIRST thing a hub browser sends about a
    // session nobody has viewed yet — its mirror lookup opens the link, and the frame arrives while
    // the socket is still dialing. Dropping it would mean "the hub ignored park" for exactly the
    // sync-mirror-only case must route. Bounded, and flushed the moment the box says hello.
    // + a FULL queue is a relay exit for a submit-prompt (answer, do not drop) AND for every other owner-input type, which no longer reports success for a frame it dropped — interceptRelay ignores this value, so a relayed remote id stays handled.
    if (link.inputLedger && msg?.type === 'input') { link.inputLedger.openRun(); link.inputLedger.stamp(msg); return true; } /* an `input` frame forwarded while the link is NOT ready is STAMPED into the ledger (held, not yet sent) instead of the ≤64 pendingSends queue — it replays in seq order on the next hello and takes the held fields there. Opening the run here covers a link that went !ready without a noteState (a first dial); every other !ready path opens it through. */ if (link.pendingSends.length >= PENDING_SEND_MAX) { S.health.noteUpstreamDrop(link, sessionId, msg?.type, 'queue-full', d); if (msg?.type === 'submit-prompt') return _failSubmit(link, sessionId, msg, ctx, 'relay_queue_full', d); return false; }
    link.pendingSends.push(msg);
    if (msg?.type === 'keyframe-req') S.relayDiag.noteKeyframeReq(sessionId, 'queuedNotReady', msg, d.now());
    if (msg?.type === 'submit-prompt') S.relaySubmit.logRelaySubmit(d.log, { outcome: 'queued', reason: '', msg, link, now: d.now() });
    return true;
  }
  const sent = _sendUpstream(link, S._toBoxHop(link, msg), d);
  // a send that did not reach the box is a relay exit for a submit-prompt.
  if (msg?.type === 'submit-prompt' && !sent) return _failSubmit(link, sessionId, msg, ctx, 'relay_send_failed', d);
  if (msg?.type === 'submit-prompt') S.relaySubmit.logRelaySubmit(d.log, { outcome: 'forwarded', reason: '', msg, link, now: d.now() });
  if (msg?.type === 'keyframe-req') S.relayDiag.noteKeyframeReq(sessionId, 'forwarded', msg, d.now());
  // a relayed kill changes the box's session list, so the catalog re-reads it right away
  // rather than waiting out the ~15 s probe cadence (the row becomes exited on the box), and the
  // in-memory mirror registration for the killed id is dropped (the catalog keeps routing it).
  if (sent && msg.type === 'kill') {
    S.remoteMachineCreate.forgetMirrorSession(sessionId);
    if (typeof d.onRelayedKill === 'function') {
      try { d.onRelayedKill(link); } catch { /* expected: a catalog fault never breaks the relay */ }
    }
  }
  return sent;
}

//
// The dispatch seam
//

/** Pre-dispatch hook (lib/ws-router.js). Returns true only for a frame that names at least one
 * MIRROR session; every other frame returns false immediately — no msg mutation, no allocation on
 * the local path — so a local session's handling is byte-identical to.
 */
function interceptRelay(ctx, msg, deps) {
  if (!msg || typeof msg !== 'object') return false;
  const type = typeof msg.type === 'string' ? msg.type : '';
  if (!S.RELAY_TYPES.has(type)) return type === 'relay-prewarm' && S.prewarmViewerLink(ctx, msg, _d(deps), _ensureViewerLink); // hub desktop parity: page→hub only, never relayed (not a RELAY_TYPES member)
  const d = _d(deps);
  // `view` is a FULL SET incl. Ids the browser STOPPED showing — reconcile
  // before the mirror lookup, since a frame naming no mirror is exactly the "switched away" frame.
  if (type === 'view') { S.noteSessionListView(ctx && ctx.ws, msg); return _reconcileView(ctx, msg, d); } // the hidden/shown mark for the session-list stream, before any mirror routing
  // The common case is a LOCAL session, which must take the byte-identical existing path: one id
  // string, one mirror-map miss, `false`. `sessionIdsOf` is only paid for `view`, the one type that
  // declares a set — so a keystroke on a local session never allocates here.
  const ids = type === 'view' ? S.sessionIdsOf(msg) : [(S._string(msg.id || msg.sessionId, 200))];
  if (ids.length === 0 || !ids[0]) return false;

  const mirrors = [];
  for (const id of ids) {
    const mirror = d.mirrorFor(id);
    // a PEER socket's frame for a MIRROR id is refused HERE — before any dial —
    // so no CTM forwards a forwarded request. A browser socket, or a frame
    // whose id is local (mirror === null), is untouched.
    if (mirror && S.isPeerSocket(ctx.ws)) {
      _refusePeerMirror(ctx, id, mirror, type, d);
      return true;
    }
    if (mirror) mirrors.push({ id, mirror });
  }
  // NO `[kill-drop]`
  // warn here. A frame naming no mirror is an ordinary LOCAL session, and returning false hands it to
  // the local handler in the same turn — nothing is dropped (the old line cried "drop" for the one
  // path that never drops). The two REAL drops keep their warn: `relay-link-closed` above and
  // `relay-no-link` below.
  if (mirrors.length === 0) { if (S.health.PROBED_TYPES.has(type) && !S.health.isLocalSession(d, ids[0])) S.health.noteUpstreamDrop(null, ids[0], type, 'mirror-miss', d); return false; } // `return false` is unchanged (a local session's path stays byte-identical); only a probed type whose id this hub neither owns nor mirrors is recorded — the OTHER wordless exit. No new allocation: ids[0] and the memoized d already exist here.
  // A `view` frame declaring BOTH local and remote sessions is left to the local handler (it owns
  // the local viewer set); the mirror ids are still registered below.
  const mixedView = type === 'view' && mirrors.length !== ids.length;

  let handled = true;
  // The viewer links this frame touched, so their idle close can be re-evaluated once per frame
  // (see the forward-only note below) instead of at every early `continue`.
  const touched = [];
  for (const { id, mirror } of mirrors) {
    // the link is resolved from the mirror's machine AND the calling hub socket, so each
    // hub socket relays on its OWN upstream link (one box delivery per viewer).
    const link = _ensureViewerLink(mirror, ctx, d);
    if (!link) {
      if (type === 'kill') console.warn(`[kill-drop] site=relay-no-link id=${id}`);
      if (type === 'keyframe-req') S.relayDiag.noteKeyframeReq(id, 'noLink', msg, d.now()); S.health.noteUpstreamDrop(mirror, id, type, 'no-link', d); // no link to the box — the `mirror` row (not a link) names the machine, so the record still says WHICH box went unreachable
      // ANSWERED here, never handed to the local handler (no session for a mirror id).
      if (type === 'submit-prompt') {
        S.relaySubmit.answerSubmitRelayFailure(ctx, msg, 'relay_no_link', { ..._submitIo(d), link: null });
        continue;
      }
      // a lifecycle frame for a box the hub cannot dial is
      // answered HERE with a typed `machine_unreachable` refusal — falling through to the hub's own
      // local handler would answer a false `session_not_found`. Every other type keeps today's path.
      // a Term/Conv
      // surface save for a box the hub cannot dial is answered the same way — the session exists,
      // the box is merely undialable, so `session_not_found` from the hub's local handler would be a
      // lie. The client reads `machine_unreachable` as transient and retries quietly.
      if (type === 'session-surface-preference' || S.REPLY_FOR_REQUEST[type] === 'session-lifecycle-result') {
        const row = d.machineRow(S._string(mirror && mirror.machineInstanceId, 160), d);
        const machineName = S._string((mirror && mirror.machineName) || (row && row.displayName), 200) || require('../../machine-owner-label').machineOwnerName(mirror && mirror.machineInstanceId, { fallback: 'another machine' }); // the unreachable machine's name through the ONE policy, never its id
        const refusal = type === 'session-surface-preference'
          ? { type: 'session-surface-preference', id, ok: false, code: 'machine_unreachable', machineName }
          : { type: 'session-lifecycle-result', action: type, id, ok: false, code: 'machine_unreachable', machineName, error: `${machineName || 'The machine'} is unreachable — Resume will work when it is back` };
        S._sendFrame(ctx, refusal, d);
        continue;
      }
      handled = false; continue;
    }
    touched.push(link);
    if (S.VIEW_TYPES.has(type)) {
      const first = viewSession(link, id, ctx, d);
      // `attach`/`view` are synthesized upstream by viewSession; `keyframe-req` and the rest are
      // carried verbatim below (a repeat keyframe-req is exactly what a re-sync asks for).
      if (type === 'attach' || type === 'view') continue;
      if (type === 'keyframe-req' && first) { S.relayDiag.noteKeyframeReq(id, 'swallowedFirstView', msg, d.now()); continue; } // viewSession just issued the equivalent one
    }
    if (type === 'detach') {
      releaseViewer(link, id, ctx, d);
      continue;
    }
    forward(link, msg, ctx, d); if (type === 'input') S.relayTypingRollup.noteRelayedInput(d, { machine: link.machineInstanceId, sessionId: id, interactionId: msg.interactionId, keydownAt: Number(msg.interactionStartedAt), agentType: msg.agentType, clientId: ctx && ctx.ws && ctx.ws.clientId, hasViewer: !!(link.viewers && link.viewers.get(id) && link.viewers.get(id).size > 0) }); else if (type === 'frame-receipt') S.relayTypingRollup.noteRelayedAck(d, { machine: link.machineInstanceId, sessionId: id, interactionIds: msg.interactionIds, at: d.now() }); // the hub's owner-visible relayed keystroke — the browser's keydown stamps (the `input` frame's interactionId/interactionStartedAt) are joined to the box's frame meta and the link RTT into one rollup row. `hasViewer` is the gate: an input no hub browser is viewing writes nothing. The paint side is the browser's `frame-receipt` (public/js/terminal/runtime-16.js), which echoes the box-stamped `interactionIds`; plain `ack` is delivery credit and carries no interaction ids.
  }
  // a FORWARD-ONLY viewer link — a lifecycle/prompt frame for a mirror this socket never
  // viewed — registers no viewer, so nothing above would ever arm its idle close and it would hold an
  // upstream socket open forever. Arm it here (a no-op for a link that does hold a viewer, and
  // idempotent when releaseViewer already armed it). A later attach cancels it via _clearIdleClose.
  for (const link of touched) S.linkUsage.idleOrWarm(link, d); // hub desktop parity: warm, not the 60 s idle, for a viewer link with no viewer
  return mixedView ? false : handled;
}

/** reconcile THIS socket's viewer links to what it just declared —
 * release every id it stopped declaring, register every id it declares (a first viewer still sends
 * attach + keyframe-req), then send the box ONE full-set `view` per machine. Returns true only when
 * the frame names at least one id and every one is a mirror, so the local handler keeps local ids.
 */
function _reconcileView(ctx, msg, d) {
  // a PEER socket declares no mirror. Drop every mirror id from the declared set
  // BEFORE the reconcile; a set that was ALL mirrors is refused once, for its first id. A peer view
  // that still names a local id keeps today's path (return false: the local handler owns it).
  let declared = msg;
  if (S.isPeerSocket(ctx.ws)) {
    const declaredIds = S.sessionIdsOf(msg);
    const localIds = declaredIds.filter((id) => !d.mirrorFor(id));
    if (declaredIds.length > 0 && localIds.length === 0) {
      const first = declaredIds[0];
      _refusePeerMirror(ctx, first, d.mirrorFor(first), 'view', d);
      return true;
    }
    declared = { ...msg, ids: localIds };
    if (Array.isArray(msg.shownIds)) {
      declared.shownIds = msg.shownIds.map((id) => S._string(id, 200)).filter((id) => id && !d.mirrorFor(id));
    }
  }
  const owned = listLinks().filter((l) => l.kind === 'viewer' && l.viewerCtx === ctx);
  const touched = [];
  for (const e of S.planViewReconcile(declared, owned, d.mirrorFor, ctx)) {
    let link = e.link;
    if (!link && (e.keep.length || (e.shown || []).length)) {
      const seed = d.mirrorFor(e.keep[0] || e.shown[0]);
      link = seed ? _ensureViewerLink(seed, ctx, d) : null;
    }
    if (!link) continue; // no mirror no machine row: nothing to relay and nothing to release
    touched.push(link);
    for (const id of e.drop) releaseViewer(link, id, ctx, d);
    // the frame is built ONCE, held on the link, and sent. A send that did not reach the box
    // (still dialing) leaves `lastView` armed, so _onHello replays it — the box's view of what this
    // hub socket shows can no longer be lost to a dial that had not finished when the tab changed.
    // recorded BEFORE the keep-loop, so a first viewer's `_attachUpstream` reads THIS
    // view's shown-set, and so `_keyframeShownDeclared` can tell a just-shown declared id from one
    // already keyframed this generation.
    const sourceReason = S._string(msg.reason, 48); const frame = { // the page's own view reason rides upstream
      type: 'view', ids: e.keep, activeId: e.activeId, reason: 'hub-view', ...(sourceReason ? { sourceReason } : {}), ...(e.shown ? { shownIds: e.shown } : {}),
    };
    link.lastView = frame;
    for (const id of e.keep) viewSession(link, id, ctx, d);
    _keyframeShownDeclared(link, e.keep, d); // a declared id this view just made shown gets its keyframe-req+wake once
    const sent = _sendUpstream(link, frame, d);
    S.relayDiag.noteViewReconcile(sent ? 'sent' : 'droppedNotReady');
  }
  for (const link of touched) S.linkUsage.idleOrWarm(link, d); // hub desktop parity: a released (or window-hidden) viewer link holds `warm`
  // `declared` (the peer-filtered set), not `msg`, is what this socket is claiming — so a peer
  // view that kept a local id returns false and the local handler still runs.
  const ids = S.sessionIdsOf(declared);
  return ids.length > 0 && ids.every((id) => !!d.mirrorFor(id));
}

/** the VIEWER link for (mirror.machineInstanceId, ctx) — replaces the old machine-only
 * `_ensureLink`, so each hub socket gets its own upstream link and therefore its own box delivery.
 * Reuse clears the idle close. A missing ctx (or a ctx with no ws) has no per-socket identity and
 * falls back to the control link, silently.
 */
function _ensureViewerLink(mirror, ctx, d) {
  const machineId = S._string(mirror && mirror.machineInstanceId, 160);
  if (!machineId) return null;
  if (!ctx || !ctx.ws) return openLink(machineId, d);
  const row = d.machineRow(machineId, d);
  if (!row) return null;
  const link = _openKeyed(S._viewerKey(machineId, ctx), row, d, 'viewer', ctx);
  if (link) {
    // this socket now owns a viewer link — hook its close here too, not only in
    // viewSession, so a FORWARD-ONLY relay (a lifecycle/prompt frame for a mirror it never viewed)
    // is still released the moment the socket goes away. Idempotent per socket.
    _hookSocketClose(ctx, d);
    _clearIdleClose(link, d);
  }
  return link;
}

function installIntercept() {
  if (S._uninstallIntercept) return S._uninstallIntercept;
  S._uninstallIntercept = S.registerWsPreDispatchHook('remote-machine-link', (ctx, msg) => interceptRelay(ctx, msg)); S._uninstallRecycle = S.registerWsPreDispatchHook('remote-machine-link-recycle', (ctx, msg) => S.relayRecycle.interceptRecycle(ctx, msg, { getDeps: _d, linkFor, closeLink, ensureViewerLink: _ensureViewerLink, sendFrame: S._sendFrame })); S._uninstallDiscard = S.registerWsPreDispatchHook('remote-machine-link-discard', (ctx, msg) => S.relayHeldDiscard.interceptDiscard(ctx, msg, { getDeps: _d, linkFor, sendFrame: S._sendFrame })); // `relay-held-discard` is handled BEFORE the relay check (it is not in RELAY_TYPES) and never forwarded to a box — the same folded one-line shape as `relay-recycle`. // `relay-recycle` is handled BEFORE the relay check (it is not in RELAY_TYPES) and never forwarded to a box — the private opener/closer arrive as deps so this file exports nothing new
  return S._uninstallIntercept;
}

function closeLink(link, deps) {
  const d = _d(deps);
  if (!link || link.closed) return;
  S.relayLinkRtt.noteLinkClosed(link.machineInstanceId, d); S.noteOwnerAskLinkDown(link); // a closed CONTROL link marks its machine's owner-ask set stale. A close opens the machine's "not open" interval, so linkDownMs counts ms with no viewer link
  S.relaySubmit.settleSubmitRoutes(link, { ..._submitIo(d), pendingKey: S._pendingKey, sessionIdsOf: S.sessionIdsOf });
  link.closed = true; S.health.clearProbe(link, d); S.lqWiring.noteLinkClosed(link, d); S.health.logLinkClose(link, 'closed', d); if (link.inputLedger) link.inputLedger.refuseAll('relay_link_lost'); S.linkState.noteState(link, { state: S.linkState.LINK_STATE.CLOSED, refusedReason: 'relay_link_lost' }, d); // + a closed link holds no probe (a probe fires only for a LIVE generation) and logs the close the logs never had. Every entry still held when the link is DESTROYED is refused visibly — only abandonment (_forceReconnect) keeps them for replay. The refused count and reason reach the page here (the refusal above already moved the count; this is the transition that says the link is gone)
  if (link.reconnectTimer) {
    try { d.clearTimeoutFn(link.reconnectTimer); } catch { /* expected: the injected timer is already cleared */ }
    link.reconnectTimer = null;
  }
  _clearIdleClose(link, d);
  S.retarget.clearUplinkWait(link, d); // a closed link holds no armed uplink wait timer
  // the close settles the in-flight catalog request ONCE — the record's own settle
  // clears its deadline and releases its user — and a closed link holds no standing watch.
  S._catalogLane.settleCatalogWaiters(link, { ok: false, code: 'machine_unreachable', error: 'link_gone' });
  S._catalogLane.releaseCatalogWatch(link, d);
  S.linkUsage.releaseAllPurposes(link); // a closed link holds no purpose (its release closures become no-ops)
  _stopHeartbeat(link, d);
  S.relaySocketRetirement.retireLinkSocket(link); // remembered before the reference is dropped (see lib/relay-socket-retirement.js)
  const socket = link.socket;
  link.socket = null;
  link.ready = false;
  link.generation += 1;
  try { socket?.close?.(); } catch { /* expected: the upstream socket is already gone */ }
  // the Map is keyed by `link.key` (machineId for a control link, _viewerKey for a
  // viewer link) — never by machineId alone, or closing one viewer's link would evict another's.
  const key = link.key || link.machineInstanceId;
  if (S._links.get(key) === link) S._links.delete(key);
}

/** announce a
 * planned restart on every OPEN CONTROL link THIS process dialed.
 * Those sockets live in `S._links` — this process is their CLIENT, the peer is the server — so they
 * are NOT in `S.wss` and the restart-guard notice never reaches them. Without this frame a peer whose
 * only link to the restarting hub is the one the hub dialed sees the link die as a bare 1006 and
 * cannot tell a planned restart from a crash.
 * Sent through the module's ONE upstream write (`_sendUpstream`, the same path every relayed frame
 * takes — the off-protocol-send ratchet forbids a second raw `.send(`). An open link that has not yet
 * completed its `hello` is NOT announced: there is no peer-side entry to receive it.
 * Returns the number of links the frame actually reached. Never throws: a per-link fault is REPORTed.
 */
function announceToOutboundLinks(frame, deps = {}) {
  const d = _d(deps);
  let sent = 0;
  for (const link of S._links.values()) {
    if (!link || link.kind !== 'control' || link.closed) continue;
    const socket = link.socket;
    if (!socket || socket.readyState !== 1) continue;
    try {
      if (_sendUpstream(link, frame, d)) sent += 1;
    } catch (error) {
      _report(d, `link ${link.machineInstanceId}: restart announce failed: ${error?.message || error}`); // REPORT: a fault on one link must not stop the others
    }
  }
  return sent;
}

/** close every outbound CONTROL link this process dialed with
 * `code`/`reason` — the same 1012 / 'CTM restart' the browser sockets already get
 * (server/parts/59-api-diagnostics-2.js `_closeWebSocketClientsForRestart`; `'CTM shutdown'` on the
 * SIGTERM path) — so a peer that only holds this hub's dialled link reads the same planned restart
 * instead of a bare 1006.
 * Each link is marked `closed` BEFORE its socket closes. That is this module's existing "do not
 * reconnect" mechanism: `_dial`/`_scheduleReconnect` return early on `link.closed`, and the socket's
 * own 'close' handler gates on `isCurrent()` (`!link.closed`), so no reconnect dial is ever scheduled
 * during teardown. Resolves once every socket has closed, or after `graceMs` (unref'd timer) so a
 * wedged socket can never hold the exit open. Never throws.
 */
function closeOutboundLinksForShutdown(opts = {}, deps = {}) {
  const d = _d(deps);
  const code = Number.isInteger(opts.code) ? opts.code : 1012;
  const reason = S._string(opts.reason, 200) || 'CTM shutdown';
  const graceMs = Number.isFinite(opts.graceMs) ? Math.max(0, opts.graceMs) : 750;
  const waits = [];
  for (const link of S._links.values()) {
    if (!link || link.kind !== 'control' || !link.socket) continue;
    const socket = link.socket;
    link.closed = true; // the existing no-reconnect marker — see _dial _scheduleReconnect the socket 'close' handler
    if (link.reconnectTimer) {
      try { d.clearTimeoutFn(link.reconnectTimer); } catch { /* expected: the injected timer is already gone */ }
      link.reconnectTimer = null;
    }
    _stopHeartbeat(link, d);
    waits.push(new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      try {
        if (typeof socket.once === 'function') socket.once('close', finish);
        socket.close(code, reason);
      } catch (error) {
        _report(d, `link ${link.machineInstanceId}: shutdown close failed: ${error?.message || error}`); // REPORT: the process is exiting; a failed close must not throw
        finish();
      }
    }));
  }
  if (waits.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = d.setTimeoutFn(resolve, graceMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    // Never rejects: a close fault is already REPORTed above, and the grace timer is the only bound.
    Promise.all(waits).then(resolve, resolve);
  });
}

function _report(d, message) {
  // REPORT (never throw): a link fault is a degraded remote session, not a hub fault.
  if (d && d.log && typeof d.log.warn === 'function') d.log.warn(`[remote-machine-link] ${message}`);
}

/** Plain snapshot of the peer-hop refusal counters, for tests and a hub diagnostics read. */
function hopRefusedCounters() {
  return [...S._hopRefused.values()].map((entry) => ({ ...entry }));
}

/** `noteHopRefused`: count always, log at most once per (peer, machine) per 60 s. */
function _noteHopRefused(event, d) {
  const peer = S._string(event && event.peer, 160);
  const machine = S._string(event && event.machine, 160);
  const type = S._string(event && event.type, 60);
  const key = `${peer}\u0000${machine}`;
  const entry = S._hopRefused.get(key) || { peer, machine, count: 0, type };
  entry.count += 1;
  entry.type = type;
  S._hopRefused.set(key, entry);
  const now = d && typeof d.now === 'function' ? d.now() : Date.now();
  if (S.shouldLogHopRefused(peer, machine, now) && d && d.log && typeof d.log.warn === 'function') {
    d.log.warn(S.hopRefusedLogLine(peer, machine, type));
  }
}

/**
 * a PEER socket's frame for a MIRROR id is refused — one typed `session-lifecycle-result`
 * with `code:'machine_forward_loop'` on the socket that sent it, plus one `hop_refused` ledger entry.
 * The caller returns `true` (the frame is handled: nothing is dialled and no local handler runs).
 */
function _refusePeerMirror(ctx, id, mirror, type, d) {
  S._sendFrame(ctx, {
    type: 'session-lifecycle-result',
    action: type,
    id,
    ok: false,
    code: 'machine_forward_loop',
    error: 'This session belongs to another machine. Open it on that machine or through the coordinator.',
  }, d);
  // A sync peer carries peerInstanceId; a reach principal carries reachPeerInstanceId (lib/auth-context.js).
  const auth = (ctx && ctx.ws && ctx.ws.auth) || {};
  d.noteHopRefused({ peer: auth.peerInstanceId || auth.reachPeerInstanceId || auth.deviceId, machine: mirror && mirror.machineInstanceId, type }, d);
}

/** report an
 * upstream frame the relay cannot route — once per (link, type), so a repeating unnamed frame
 * cannot flood the log while the first occurrence still shows up in `ctm.log`.
 */
function _reportUnroutedOnce(link, type, d) {
  const key = S._string(type, 60) || '(none)';
  if (!link._unroutedTypes) link._unroutedTypes = new Set();
  if (link._unroutedTypes.has(key)) return;
  link._unroutedTypes.add(key);
  _report(d, `link ${link.machineInstanceId}: dropped upstream frame type=${key} (names no session)`);
}

/** Test seam: links and their timers are module state and must never leak between tests. */
function _resetForTests() {
  require('../../hub-bridge-hello-refresh')._resetForTests(); // no leaked registry listener
  for (const link of [...S._links.values()]) {
    link.closed = true;
    // A pending catalog request is settled, not abandoned: an unresolved promise would keep a
    // test's await (and the process) alive.
    S._catalogLane.settleCatalogWaiters(link, { ok: false, code: 'machine_unreachable', error: 'link_closed' });
    try { link.reconnectTimer && clearTimeout(link.reconnectTimer); } catch { /* expected: test teardown */ }
    try { link.idleTimer && clearTimeout(link.idleTimer); } catch { /* expected: test teardown */ }
    try { link.heartbeatTimer && clearInterval(link.heartbeatTimer); } catch { /* expected: test teardown */ }
  }
  S._links.clear(); S._catalogLane.resetSeedSkipped(); // the seed-skip window is module state too
  // the undelivered/upstream-refusal counters are module state too — a test that drove
  // drops must not leak its rows into the next one. Both ledgers now live in the split module
  // (lib/remote-machine-link-delivery.js), whose factory exposes the one reset seam.
  S.resetRelayDeliveryCounters();
  // the relay-diagnostics counters are module state too (this also clears the
  // relayed-submit counters and their rate-limit windows — see lib/relay-diagnostics.js).
  S.relayDiag.resetRelayDiagnostics();
  S.relaySocketRetirement.ledger.clear(); // the retired-socket ledger is module state too
  // the hop-refusal ledger and its log throttle are module state too.
  S._hopRefused.clear(); S.health.resetForTests(); S.relayRecycle.resetForTests(); S.linkState.resetForTests(); // the relay-upstream-drop throttle ledger is module state too (lib/relay-upstream-health.js); so is the recycle's per-(machine, page socket) throttle; so is the per-machine `_openPending` banner memory, else a machine an earlier test left silent makes the next test's hello push an extra `open` frame
  S.resetHopRefusedThrottle();
  require('../../remote-machine-link-sinks')._resetForTests(); // the owner-ask sink is module state too
  S._injected = null;
  // drop the route-change subscription (a torn-down test leaks no listener into the
  // next one), then put exactly one back — module state outlives this call.
  if (S._unsubscribeRouteChange) S._unsubscribeRouteChange();
  S._unsubscribeRouteChange = null;
  _wireRouteChange();
}
exports.configure = configure;
exports.setDiagnosticsSink = setDiagnosticsSink;
exports._defaultMachineRow = _defaultMachineRow;
exports._productionDeps = _productionDeps;
exports._d = _d;
exports._onRouteChange = _onRouteChange;
exports._wireRouteChange = _wireRouteChange;
exports._newLink = _newLink;
exports.linkFor = linkFor;
exports.listLinks = listLinks;
exports.openLink = openLink;
exports._openKeyed = _openKeyed;
exports._dial = _dial;
exports._onSocketGone = _onSocketGone;
exports._noteHealth = _noteHealth;
exports._scheduleReconnect = _scheduleReconnect;
exports._startHeartbeat = _startHeartbeat;
exports._stopHeartbeat = _stopHeartbeat;
exports.heartbeatTick = heartbeatTick;
exports._forceReconnect = _forceReconnect;
exports._onUpstreamFrame = _onUpstreamFrame;
exports._isReachLink = _isReachLink;
exports._onHello = _onHello;
exports._attachUpstream = _attachUpstream;
exports._sendUpstream = _sendUpstream;
exports._submitIo = _submitIo;
exports._failSubmit = _failSubmit;
exports._routeAuthError = _routeAuthError;
exports._routeReplyToOrigin = _routeReplyToOrigin;
exports._deliverFrameDirect = _deliverFrameDirect;
exports._fanout = _fanout;
exports._hookSocketClose = _hookSocketClose;
exports.viewSession = viewSession;
exports.releaseViewer = releaseViewer;
exports.releaseSocket = releaseSocket;
exports._maybeScheduleIdleClose = _maybeScheduleIdleClose;
exports._clearIdleClose = _clearIdleClose;
exports.holdPurpose = holdPurpose;
exports.releaseLinkPurpose = releaseLinkPurpose;
exports.heldPurposes = heldPurposes;
exports.forward = forward;
exports.interceptRelay = interceptRelay;
exports._reconcileView = _reconcileView;
exports._ensureViewerLink = _ensureViewerLink;
exports.installIntercept = installIntercept;
exports.closeLink = closeLink;
// the restarting process's two new outbound-link actions.
exports.announceToOutboundLinks = announceToOutboundLinks;
exports.closeOutboundLinksForShutdown = closeOutboundLinksForShutdown;
exports._report = _report;
exports.hopRefusedCounters = hopRefusedCounters;
exports._noteHopRefused = _noteHopRefused;
exports._refusePeerMirror = _refusePeerMirror;
exports._reportUnroutedOnce = _reportUnroutedOnce;
exports._resetForTests = _resetForTests;
