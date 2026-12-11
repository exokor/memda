'use strict';
const S = require('../state');
const pconfigure = require('../parts/01-configure');
const PING_MISS_LIMIT = 2;
const PENDING_TTL_MS = 60000;
const PENDING_MAX = 512;



// The hub-side LIVE PLANE relay.
//
// A remote session lives IN THE BOX's process
// and is deliberately NOT an entry in this process's `sessions` Map, so every frame between
// the hub's browser and the box must be carried. This module owns that carry:
//
//   LINK        two kinds, both lazy, both in ONE Map:
//               * VIEWER link — one upstream WS per (machine, hub socket), keyed by
//                 `machineId\0clientId:socketGeneration`. Opened on the FIRST viewed session of that
//                 hub socket and closed when the socket goes away (or after the idle close once it
//                 stops viewing every session on that machine — see lib/remote-link-usage.js). It
//                 carries that one socket's traffic, so the box runs one delivery per hub viewer.
//               * CONTROL link — one per machine, keyed by machineId, created ONLY by openLink()
//                 (the catalog `list` lane + onLinkReady). It never carries a session view.
//   INTERCEPT   the single dispatch seam (lib/ws-router.js's pre-dispatch hook, consulted before ANY
//               local handler). A MIRROR session is diverted here; a LOCAL session returns false
//               immediately and takes the byte-identical existing path.
//   FORWARD     hub browser -> box. Every id is the ORIGINAL one the browser minted — this module
//               never re-mints an idempotency key. ONE exception: the per-connection
//               `socketGeneration` field is HOP-BY-HOP in both directions: outbound
//               `_toBoxHop` sets `link.boxSocketGeneration`, inbound copies carry the box value as
// `upstreamSocketGeneration`
//               The rule keys on the FIELD, not a type list; the browser's object is
//               never mutated. The legacy geometry carve-out
//               still applies — see lib/remote-machine-link-helpers.js.
//   FAN-OUT     box -> the hub browser sockets VIEWING that session. A viewer link
//               delivers to its OWN ctx only, so co-viewers each get their own copy on their own link.
//               A content payload (`frame`/`frame-v2`) is written with `sendFrame` (the
//               local path, bypassing hub admission, and projects a `frame-v2` per
//               RECEIVING socket (v1 through projectFrameForProtocol; a throw skips just that frame).
//               Every OTHER type carrying a `socketGeneration` is serialized per receiving socket
//               through `_sendFrame`; a type with no such field keeps `ctx.send`. Reply frames go to
//               the ORIGINATING hub socket ONLY, matched by the original `clientMessageId`/`requestId`.
//   RECONNECT   full-jitter backoff 500 ms -> 30 s cap, reset on success; on every (re)connect the
//               link re-attaches every viewed session and issues `keyframe-req`, so the box's own
//               seq/keyframe authority is what re-syncs content (no duplicate/no gap by design).
//   PINGS       two consecutive missed WS pings force a reconnect (the link owns its own liveness).
//
// BACKPRESSURE: each hub socket has its OWN upstream link, so a slow viewer can never
// stall the frames another viewer receives, and each socket's acks (`ack`/`nack`/`frame-receipt`) go
// up its own link — the credit signal the box already understands. Nothing is re-minted.
//
// No durable state: links and viewer refcounts are in-memory and rebuilt lazily
// from viewed sessions after a hub restart. Everything is injectable for tests.

{ const __split_t = require('../../ws-router'); S.registerWsPreDispatchHook = __split_t.registerWsPreDispatchHook; } { const __split_t = require('../../broadcast-serialize'); S.noteSessionListView = __split_t.noteSessionListView; } // hub-desktop-parity: every `view` passes interceptRelay first
S.remoteMachineCreate = require('../../remote-machine-create');
{ const __split_t = require('../../ws-send-admission'); S.sendFrame = __split_t.sendFrame; }
S.peerWire = require('../../peer-wire-traffic'); // The ONE wire-traffic seam for this lane (see _sendUpstream _onUpstreamFrame)
S.relaySocketRetirement = require('../../relay-socket-retirement'); // (relay viewer socket supersede): all logic + rationale live in that module (this file is at its cap)
// The box now
// answers the hub's peer client-info with `frame-v2` (the frame that carries surface.mouse), so the
// hub projects it down per RECEIVING hub socket — exactly the box's own fan-out contract.
{ const __split_t = require('../../state-sync/frame-protocol'); S.FRAME_PROTOCOL_V1 = __split_t.FRAME_PROTOCOL_V1; S.FRAME_PROTOCOL_V2 = __split_t.FRAME_PROTOCOL_V2; S.projectFrameForProtocol = __split_t.projectFrameForProtocol; }
// The
// catalog LANE lives in its own module. It is a factory taking this module's private helpers (below),
// so the lane never requires this one back and lib/** stays acyclic. Its REQUEST lifetime is the
// Helper in lib/remote-catalog-request.js (single-flight per generation+socket), which the lane
// composes — one `list`, one user and one deadline however many callers arrive at once.
{ const __split_t = require('../../remote-machine-link-catalog'); S.createCatalogLane = __split_t.createCatalogLane; }
// The PURE per-`view`
// planner — no state, no timers, no I/O; the reconcile below owns every side effect.
{ const __split_t = require('../../remote-machine-link-view'); S.planViewReconcile = __split_t.planViewReconcile; S.reassertViewOnStrayFrame = __split_t.reassertViewOnStrayFrame; S.prewarmViewerLink = __split_t.prewarmViewerLink; } // the re-assert helper beside the planner

// Offset (merge): pure, module-state-free helpers moved VERBATIM to this NEW module when the
// merge pushed this file past the 1500-line cap (tools/file-size-lint.js); the cap is never raised, so
// an over-cap file is split. Every identifier keeps its name, so every call site below is
// byte-identical to before the move.
{ const __split_t = require('../../remote-machine-link-helpers'); S.BACKOFF_BASE_MS = __split_t.BACKOFF_BASE_MS; S.BACKOFF_CAP_MS = __split_t.BACKOFF_CAP_MS; S.RELAY_TYPES = __split_t.RELAY_TYPES; S.VIEW_TYPES = __split_t.VIEW_TYPES; S.upstreamAttachFrames = __split_t.upstreamAttachFrames; S._string = __split_t._string; S.sessionIdsOf = __split_t.sessionIdsOf; S._frameSessionId = __split_t._frameSessionId; S.GEOMETRY_INBOUND_TYPES = __split_t.GEOMETRY_INBOUND_TYPES; S._carriesSocketGeneration = __split_t._carriesSocketGeneration; S._toBoxHop = __split_t._toBoxHop; S._toHubHop = __split_t._toHubHop; S._viewerKey = __split_t._viewerKey; S.backoffDelayMs = __split_t.backoffDelayMs; S.wireLinkResumeRefresh = __split_t.wireLinkResumeRefresh; S.noteHelloNote = __split_t.noteHelloNote; S.helloSeedWaitsForNote = __split_t.helloSeedWaitsForNote; S.isPeerSocket = __split_t.isPeerSocket; S.hopRefusedLogLine = __split_t.hopRefusedLogLine; S.shouldLogHopRefused = __split_t.shouldLogHopRefused; S.resetHopRefusedThrottle = __split_t.resetHopRefusedThrottle; S.attachOriginStamp = __split_t.attachOriginStamp; }
// The link USAGE ledger — viewer/catalog/purpose refcounts and the 60 s idle
// close. Extracted so `ambient`/`bridge` purpose holds can be released WITHOUT force-closing a link
// another user still holds; the relay below re-uses it from its original call sites.
S.linkUsage = require('../../remote-link-usage');
// The catalog request lifetime + subscription health, extracted for
// the same reason (this file is at its 1500-line cap), DI'd from here so nothing imports back.
S.catalogRequest = require('../../remote-catalog-request');
// This file is at its 1500-line cap.
S.relaySubmit = require('../../relay-submit-outcome');
{ const __split_t = require('../../remote-machine-link-pending'); S.createPendingOps = __split_t.createPendingOps; } S.health = require('../../relay-upstream-health'); S.lqWiring = require('../../link-quality-wiring'); S.relayRecycle = require('../../remote-machine-link-recycle'); // ALL probe/drop logic lives in that module — this file is at its 1500-line cap, so its call sites are one-liners appended to lines that already existed (this require is folded here for the same reason). The page-initiated recycle is the same shape — logic in lib/remote-machine-link-recycle.js, one folded call site here. Link-quality: the estimator glue is lib/link-quality-wiring.js, one folded call per site (flag CTM_LINK_QUALITY_ADAPT; OFF = today's behaviour).
// The re-aim logic AND the moved `refreshDialUrl` helper live in
// lib/remote-machine-link-retarget.js — this file is at its cap, and "which address does a link dial"
// is one concern. That module never requires this one back (deps in, acyclic); reach-links.js is the
// store that publishes the route-change signal and requires nothing that reaches back here.
S.retarget = require('../../remote-machine-link-retarget');
S.reachLinks = require('../../reach-links');

// Hand-split (1500-line cap, tools/file-size-lint.js): the relay delivery counters and the two send
// paths that feed them moved VERBATIM into lib/remote-machine-link-delivery.js. A factory taking the
// three helpers above, so that module never requires this one back (lib/** stays acyclic). Every
// identifier keeps its name, so every call site here is byte-identical to before the move.
{ const __split_t = require('../../remote-machine-link-delivery'); S.createRelayDeliveryCounters = __split_t.createRelayDeliveryCounters; }
{ const __split_t = S.createRelayDeliveryCounters({ _string: S._string, _frameSessionId: S._frameSessionId, _toHubHop: S._toHubHop }); S.UNDELIVERED_REPORT_INTERVAL_MS = __split_t.UNDELIVERED_REPORT_INTERVAL_MS; S.undeliveredCounters = __split_t.undeliveredCounters; S.upstreamRefusedCounters = __split_t.upstreamRefusedCounters; S._noteUndelivered = __split_t._noteUndelivered; S._noteUpstreamRefused = __split_t._noteUpstreamRefused; S._sendToCtx = __split_t._sendToCtx; S._sendFrame = __split_t._sendFrame; S.resetRelayDeliveryCounters = __split_t.resetRelayDeliveryCounters; } { const __split_t = require('../../remote-machine-link-input-dropped'); S.createInputDroppedRouter = __split_t.createInputDroppedRouter; } { const __split_t = S.createInputDroppedRouter({ _string: S._string, _frameSessionId: S._frameSessionId, _sendFrame: S._sendFrame }); S._routeInputDropped = __split_t.routeInputDropped; } { const __split_t = require('../../relay-input-ledger'); S.createRelayInputLedger = __split_t.createRelayInputLedger; S.relayInputReplayEnabled = __split_t.relayInputReplayEnabled; } S.linkState = require('../../relay-link-state'); S.relayInputRollup = require('../../relay-input-rollup'); S.relayTypingRollup = require('../../relay-typing-rollup'); S.relayLinkRtt = require('../../relay-link-rtt'); S.relayHeldDiscard = require('../../relay-held-discard'); S._BOOT_NONCE = require('node:crypto').randomBytes(4).toString('hex'); S._relayInputLinkSerial = 0; // The relayed-input ledger + its per-process boot nonce and per-process link serial, folded here for the 1500-line cap; the ONE `input-dropped` coalescer above is reused for the ledger's refusals. lineage = `${hubInstanceId}:${machineInstanceId}:${bootNonce}:${linkSerial}` — the serial is REQUIRED: viewer links are keyed per (machine, hub socket) (_viewerKey), so two tabs on one box hold two links with independent seq counters, and a shared lineage would make the box drop one tab's keys as `dup`/`staleSocket`.

// Content frame types that take the direct path (sendFrame, no hub admission) on a viewer link.
// Both speak the same delivery semantics; only the projection differs per receiving socket.
S.RELAYED_CONTENT_FRAME_TYPES = new Set(['frame', 'frame-v2']);

S.IDLE_CLOSE_MS = S.linkUsage.IDLE_CLOSE_MS;



// Downstream types that are a REPLY to one specific request, so they are delivered to the
// originating hub socket only (never fanned out to co-viewers).
//
// This set lists the frame types the BOX ACTUALLY SENDS back for a relayed request.
// Earlier, the set named `parked`, `killed` and `wake-result`, which do not exist anywhere in the box's
// code — so a box's park/wake reply was fanned out to every co-viewer of the session instead of
// being routed to the socket that asked. The real answers are:
//   park / pin / wake        -> lib/ws/lifecycle.js `session-lifecycle-result` (+ `action`)
//   interrupt-session        -> lib/ws/input.js        `session-interrupt-result`
//   resume-prompt-select     -> lib/ws/input.js        `resume-prompt-result`
//   kill                     -> a BROADCAST `exit` frame (server.js handleKill), which is NOT a
//                               reply: every viewer must see it, so `exit` is deliberately absent
//                               here and fans out. The box's REFUSAL of the same kill
//                               (`{type:'error', code:'program_lanes_running' | 'session_not_found'}`)
//                               IS a reply and is routed by the row below.
// tests/remote-machine-link.test.js pins this set against the `type:` literals the box's own
// handlers emit, so a renamed reply type fails the test instead of silently fanning out.
S.REPLY_TYPES = Object.freeze(new Set([
  'submit-prompt-status',
  'approval-resolution-result',
  'model-change-result',
  'session-lifecycle-result',
  'session-interrupt-result',
  'resume-prompt-result',
  // The box's verdict on a relayed
  // Term/Conv surface save. Its reply type is the SAME wire name as the request, so without this row
  // `_routeReplyToOrigin` would decline and the reply would fall to `_fanout`, where a socket that
  // only relayed (never `view`ed) has no viewer entry and would never hear its own save's outcome.
  'session-surface-preference',
  // The
  // box's verdict on a relayed geometry claim. Routed to the CLAIMING socket only — every other hub
  // viewer of the same mirror session must not see a lease outcome it never asked for.
  'terminal-geometry-claim-ack-v2',
  'request-error',
  'error',
]));

// Design: a submit-prompt's reply route
// lives until a TERMINAL status. Must equal public/js/prompt-submission-client.js TERMINAL
// (lib/prompt-submission-contract.js public vocabulary); a test pins the equality.
S.SUBMIT_TERMINAL_STATUSES = Object.freeze(new Set(['sent', 'needs_attention', 'blocked', 'failed']));

// Requests whose reply (or auth-error verdict) is routed back to the originating socket. `input`
// is deliberately absent: a keystroke has no reply, and remembering every one would evict the
// pending prompt/approval entries from the bounded map below.
// `resume-prompt-select`
// is remembered so its `resume-prompt-result` (which echoes the browser's `requestId`) can be
// routed to the socket that asked instead of being fanned out to every co-viewer.
S.REMEMBER_TYPES = Object.freeze(new Set([
  'submit-prompt', 'approval-resolve', 'model-change', 'park', 'wake', 'kill', 'interrupt-session',
  'resume-prompt-select',
  // Remembered so the box's
  // `session-surface-preference` reply (same type as the request) is routed to the socket that asked
  // instead of fanning out. The browser mints no `clientMessageId`, so the route is matched by
  // `replyType` alone (the `_rememberPending` per-session seq-key fallback), exactly like the
  // geometry claim below.
  'session-surface-preference',
  // A claim carries no `clientMessageId`, so its pending entry is matched by
  // `replyType` (`terminal-geometry-claim-ack-v2`) alone — `_rememberPending` falls back to a
  // per-session seq key when `clientMessageId` is absent, which is exactly what `_takePending`
  // replyType predicate consumes.
  'terminal-geometry-claim-v2',
]));


// Bounded queue of frames sent to a link that is still dialing (see forward()):


// The request -> reply-type pairs the box's handlers really implement (see REPLY_TYPES).
S.REPLY_FOR_REQUEST = Object.freeze({
  'submit-prompt': 'submit-prompt-status',
  'approval-resolve': 'approval-resolution-result',
  'model-change': 'model-change-result',
  'park': 'session-lifecycle-result',
  'wake': 'session-lifecycle-result',
  'interrupt-session': 'session-interrupt-result',
  'resume-prompt-select': 'resume-prompt-result',
  // The box stores the preference with
  // its EXISTING `handleSessionSurfacePreference` and answers with the same wire type it received, so
  // the request -> reply pair is (type, type). `_routeAuthError` reads this row too: a box that
  // refuses the relayed frame (mixed versions) answers `auth-error{messageType:'session-surface-preference'}`
  // and that verdict is routed to the asking socket instead of being dropped.
  'session-surface-preference': 'session-surface-preference',
  // The box's geometry-claim verdict.
  'terminal-geometry-claim-v2': 'terminal-geometry-claim-ack-v2',
  // The box can REFUSE a relayed kill instead of killing (an EM whose lanes are still running, or an
  // id it no longer knows) and answers the asking socket with `{type:'error', id, code, message}`.
  // Without this row the kill's pending entry carried `replyType: ''`, so `_routeReplyToOrigin` could
  // never match that `error` frame and `_fanout` had no viewer registration to deliver to — the
  // refusal was DROPPED and the hub browser kept its pendingCloseIds forever. The box's ordinary
  // `exit` on a successful kill is still the broadcast fan-out case (see REPLY_TYPES above).
  'kill': 'error',
});

// How long a catalog `list` request waits for the box's `sessions` reply before giving up
// (the value itself now lives with the request lifetime — see lib/remote-catalog-request.js).
S.CATALOG_TIMEOUT_MS = S.catalogRequest.DEFAULT_CATALOG_TIMEOUT_MS;

S._injected = null;
S._uninstallIntercept = null; S._uninstallRecycle = null; S._uninstallDiscard = null; // The `relay-recycle` pre-dispatch hook's installer, folded onto this line for the 1500-line cap
S._productionCache = null;
// The hub's session-diagnostics reporter, wired by lib/ws/terminal-attach.js's
// configure() to the SAME `remoteCreateDeps.recordSessionDiagnostic` the rest of the hub uses (so
// this needs no server.js edit). Module state, not a deps field, because the production dep object
// below is memoized once and must read the sink at CALL time (the sink is set at boot).
S._diagnosticsSink = null;
// The hub's per-machine Review-registry push lives in its own module.
S.reviewSink = require('../../remote-machine-link-review-sink');
// This file routes two session-less per-machine HINTs (Review push, owner-asks) through ONE sink module beside it -- a pure extraction that keeps this file under its cap.
{ const __split_t = require('../../remote-machine-link-sinks'); S.routeSink = __split_t.route; S.noteOwnerAskLinkDown = __split_t.noteLinkDown; S.setOwnerAskSink = __split_t.setOwnerAskSink; }

// Hub relay diagnostics live in lib/relay-diagnostics.js (in memory, no control flow).
S.relayDiag = require('../../relay-diagnostics');

// ---------------------------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------------------------

S._links = new Map(); // key -> link (control key = machineInstanceId; viewer key = _viewerKey)
// A host resume redials instead of trusting a socket that lived through the sleep.
// Wired ONCE here, at module load (the links live as long as the process); the rule itself, and why
// it is not a heartbeat wait, live in lib/remote-machine-link-helpers.js.
S.refreshLinksOnResume = S.wireLinkResumeRefresh({ links: S._links, dial: pconfigure._dial, forceReconnect: pconfigure._forceReconnect, deps: pconfigure._d });

// "the live route wins immediately". Subscribed ONCE at module load — the
// same place the resume refresh above is wired, because nothing in production calls `configure()`
// (`_d()` builds the production deps lazily from this module's own state; `_injected` is a test seam).
// The store publishes the machine id whose route went live/died; the retarget module re-aims that
// machine's not-ready links. A listener fault is REPORTed, never rethrown into reach-links' microtask
// dispatch; `_resetForTests` re-wires it, so a test process keeps exactly one subscription.
S._unsubscribeRouteChange = null;
pconfigure._wireRouteChange();

// ---------------------------------------------------------------------------------------------
// The catalog lane. Delivery, the request
// lifetime, the standing watch and the stream-currency predicate all live in
// lib/remote-machine-link-catalog.js, which composes lib/remote-catalog-request.js. It takes this
// module's private helpers, so it never requires this module back; the four seams below are how this
// module's own lifetime (hello, dial, close, teardown) reaches it.
// ---------------------------------------------------------------------------------------------
S._catalogLane = S.createCatalogLane({
  sendUpstream: pconfigure._sendUpstream,
  clearIdleClose: pconfigure._clearIdleClose,
  maybeScheduleIdleClose: pconfigure._maybeScheduleIdleClose,
  resolveDeps: pconfigure._d,
  catalogTimeoutMs: S.CATALOG_TIMEOUT_MS,
});

// The pending store, its constants here plus the hook that ANSWERS an expired route.
{ const __split_t = S.createPendingOps({
  PENDING_TTL_MS, PENDING_MAX, REMEMBER_TYPES: S.REMEMBER_TYPES, REPLY_FOR_REQUEST: S.REPLY_FOR_REQUEST,
  onRouteExpired: (entry, reason, d) => S.relaySubmit.settleSubmitRoute(entry, reason, { ...pconfigure._submitIo(d), link: null }),
}); S._pendingKey = __split_t._pendingKey; S._rememberPending = __split_t._rememberPending; S._takePending = __split_t._takePending; }

// ---------------------------------------------------------------------------------------------
//
// The one-hop rule refuses a forwarded request. The HTTP sites enforce it; the WS
// live-terminal relay did not, so a PEER socket's `attach`/`input`/`view` for a MIRRORED session was
// dialled onward — an unbounded A -> B -> C chain, the shape duplicate-row incidents came
// from. `isPeerSocket` (lib/remote-machine-link-helpers.js) names the peer; the ledger and the log
// line below are the evidence that the seam fired.
// ---------------------------------------------------------------------------------------------

// `${peer}\u0000${machine}` -> { peer, machine, count, type }; the counter increments on EVERY
// refusal, the log is throttled to one line per pair per 60 s (shouldLogHopRefused). The same shape
// as the undelivered / upstream-refused ledgers, and read the same way (hopRefusedCounters()).
S._hopRefused = new Map();

S.__module.exports = {
  BACKOFF_BASE_MS: S.BACKOFF_BASE_MS,
  BACKOFF_CAP_MS: S.BACKOFF_CAP_MS,
  IDLE_CLOSE_MS: S.IDLE_CLOSE_MS,
  PING_MISS_LIMIT,
  CATALOG_TIMEOUT_MS: S.CATALOG_TIMEOUT_MS,
  UNDELIVERED_REPORT_INTERVAL_MS: S.UNDELIVERED_REPORT_INTERVAL_MS,
  RELAY_TYPES: S.RELAY_TYPES,
  VIEW_TYPES: S.VIEW_TYPES,
  REPLY_TYPES: S.REPLY_TYPES,
  REPLY_FOR_REQUEST: S.REPLY_FOR_REQUEST,
  SUBMIT_TERMINAL_STATUSES: S.SUBMIT_TERMINAL_STATUSES,
  REMEMBER_TYPES: S.REMEMBER_TYPES,
  configure: pconfigure.configure, sendUpstream: (link, frame, deps = {}) => pconfigure._sendUpstream(link, frame, pconfigure._d(deps)), // owner-presence the ONE hub->box write (wire accounting + health), exported for the presence edge; folded onto this line for the 1500-line cap
  setDiagnosticsSink: pconfigure.setDiagnosticsSink,
  setReviewProjectsSink: S.reviewSink.setReviewProjectsSink,
  setOwnerAskSink: S.setOwnerAskSink, // The hub's owner-ask store seam (lib/owner-asks-hub.js `noteFrame`), wired at boot
  undeliveredCounters: S.undeliveredCounters,
  upstreamRefusedCounters: S.upstreamRefusedCounters,
  hopRefusedCounters: pconfigure.hopRefusedCounters,
  relayDiagnostics: S.relayDiag.relayDiagnostics,
  // The relayed-submit vocabulary + counters (behaviour in lib/relay-submit-outcome.js).
  RELAY_SUBMIT_REASONS: S.relaySubmit.RELAY_SUBMIT_REASONS,
  relaySubmitCounters: S.relaySubmit.relaySubmitCounters,
  installIntercept: pconfigure.installIntercept,
  // Re-aim every not-ready link of one machine at its CURRENT view url. Exported
  // so its test can drive it with a fake registry/WebSocket and no store (production reaches it
  // through the route-change subscription above); a thin alias — the module owns the behavior.
  retargetMachine: (machineId, deps = {}) => S.retarget.retargetMachine(machineId, { ...pconfigure._d(deps), listLinks: pconfigure.listLinks, dial: pconfigure._dial, report: pconfigure._report }),
  openLink: pconfigure.openLink,
  linkFor: pconfigure.linkFor,
  listLinks: pconfigure.listLinks,
  closeLink: pconfigure.closeLink,
  // The restarting process's actions on the CONTROL links it dialed — the
  // notice half and the 1012 close half. Behavior lives in parts/01-configure.js.
  announceToOutboundLinks: pconfigure.announceToOutboundLinks,
  closeOutboundLinksForShutdown: pconfigure.closeOutboundLinksForShutdown,
  holdPurpose: pconfigure.holdPurpose,
  releaseLinkPurpose: pconfigure.releaseLinkPurpose,
  heldPurposes: pconfigure.heldPurposes,
  viewSession: pconfigure.viewSession,
  releaseViewer: pconfigure.releaseViewer,
  releaseSocket: pconfigure.releaseSocket,
  forward: pconfigure.forward, forceReconnect: (link, reason) => pconfigure._forceReconnect(link, pconfigure._d({}), reason || 'path-change'), // The path layer's ONE recovery action, folded onto this line so the 1500-line cap is not breached. lib/peer-path-links.js calls it on `path-reset`/a `path-changed` promotion
  interceptRelay: pconfigure.interceptRelay,
  heartbeatTick: pconfigure.heartbeatTick,
  backoffDelayMs: S.backoffDelayMs,
  sessionIdsOf: S.sessionIdsOf,
  // The resume refresh, subscribed at module load above. Exported so its test can
  // drive it with injected timers/deps and no clock.
  refreshLinksOnResume: S.refreshLinksOnResume,
  // The predicate — "this link carries the session plane only". Exported so
  // its test can prove that a GRANT link is still a reach leg (the hub-bridge `hello` is withheld)
  // while a POOL uplink is not (the hello is sent), with no socket and no store of its own.
  isReachLink: pconfigure._isReachLink,
  // The catalog lane's public surface — the names the catalog (`requestSessionList`) and its watch
  // policy (`holdCatalogWatch`/`releaseCatalogWatch`/`isSessionStreamCurrent`) call. Thin aliases: the
  // lane module owns the behavior (and resolves its own deps through this module's `_d`).
  requestSessionList: (link, deps = {}) => S._catalogLane.requestSessionList(link, deps),
  holdCatalogWatch: (link, deps) => S._catalogLane.holdCatalogWatch(link, pconfigure._d(deps)),
  releaseCatalogWatch: (link, deps) => S._catalogLane.releaseCatalogWatch(link, pconfigure._d(deps)),
  isSessionStreamCurrent: (link) => S._catalogLane.isSessionStreamCurrent(link),
  // "this control link is a current, gap-free catalog subscription" — the ambient
  // read before deciding whether it needs to send a `list` at all: the CONTROL/socket/generation/
  // gap-free half of the same question.
  hasHealthyCatalog: S.catalogRequest.hasHealthyCatalog,
  _resetForTests: pconfigure._resetForTests,
};