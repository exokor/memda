'use strict';

// Offset (merge of local main into branch `machine`): the merge pushed
// lib/remote-machine-link.js past the 1500-line cap (tools/file-size-lint.js), and the cap is never
// raised — an over-cap file is SPLIT. This module holds the pure, module-state-free blocks of that
// file, moved VERBATIM and required back under the SAME identifiers, so every call site in
// remote-machine-link.js is byte-identical to before:
//
//   * the coercers `_string` / `sessionIdsOf` (pure string shaping);
//   * the per-hop identity rewrite family (`_carriesSocketGeneration`, `_toBoxHop`, `_toHubHop`)
//     plus the legacy geometry carve-out (`GEOMETRY_INBOUND_TYPES`, `_isOutboundGeometry`) — pure
//     object copies, no link / timer / dep state;
//   * `_viewerKey` (pure key formatting);
//   * the frame's session id (`_frameSessionId`) — a pure read of `id`/`sessionId`/`ctmSessionId`
//     (host-wake-box-reconnect offset: that file is still at its 1500-line cap and
//     the resume wiring needs the room; moved VERBATIM, same name, same call sites);
//   * the full-jitter backoff math (`backoffDelayMs` + `BACKOFF_BASE_MS` / `BACKOFF_CAP_MS`);
//   * the host-resume link refresh (`wireLinkResumeRefresh`) — a DI'd loop over the caller's
//     link map, subscribing to lib/host-suspend-watch.js (a leaf: error-sink only).
//
// Nothing here reads `_links`, `_undelivered`, `_upstreamRefused`, `_injected`, any timer, or any
// injected dependency singleton, and nothing here requires remote-machine-link.js back — so the
// module graph stays acyclic (tools/dependency-lint.js). Behaviour is unchanged.
//
// The ONE piece of module state in this file is the hop-refusal log throttle (a Map of the last
// logged instant per (peer, machine) — see `isPeerSocket` / `shouldLogHopRefused` below); every other
// block is still pure.

const suspendWatch = require('./host-suspend-watch');
// The pool-uplink stamp below is the shared machine-principal class, not a bare literal.
const { isMachinePrincipal } = require('./relay-peer-sources');

const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 30000;

function _string(value, max = 200) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/**
 * The session id a frame names. `view` is the one set-declaring type, so it yields every id
 * it declares; every other type yields its single `id` (or `sessionId`, the spelling a few frames
 * use).
 */
function sessionIdsOf(msg) {
  if (!msg || typeof msg !== 'object') return [];
  if (msg.type === 'view') {
    const ids = Array.isArray(msg.ids) ? msg.ids : [];
    const out = [];
    for (const raw of ids.slice(0, 64)) {
      const id = _string(raw, 200);
      if (id && !out.includes(id)) out.push(id);
    }
    return out;
  }
  const id = _string(msg.id || msg.sessionId, 200);
  return id ? [id] : [];
}

// ---------------------------------------------------------------------------------------------
// Per-hop identity — generalises the geometry-only rule of
// RFC 9110.
//
// `socketGeneration` is minted by whichever server accepted the WS (server.js's per-connection
// `ws.socketGeneration`) and is a PER-HOP field: an intermediary must replace it before forwarding
// its message to the next hop. The rule keys on the FIELD, never on a type list — a type list
// already leaked once (a past change rewrote the geometry family only), so a future type that carries the
// field is covered without an edit here.
//
//   * inbound — `_toHubHop`: every box -> hub-browser message whose top-level
//     `socketGeneration` is a finite number > 0 is delivered as a shallow copy with
//     `socketGeneration = ctx.ws.socketGeneration` (the RECEIVING hub socket) and
//     `upstreamSocketGeneration = <the original value>` — the box's value, carried end to end
//     (RFC 9110: a fact the browser genuinely needs may not live in a hop-by-hop field).
//   * outbound — `_toBoxHop`: every hub-browser -> box message carrying the field goes
//     upstream with `socketGeneration = link.boxSocketGeneration`, plus the existing
//     `terminal-geometry-claim-v2` nested `measurement.socketGeneration` rewrite.
//
// A message WITHOUT the field (and a claim with no object `measurement`) is returned ITSELF, so it
// is delivered byte-identical to today. `clientMessageId` and every other id stay verbatim, and the
// caller's object is never mutated (a shallow copy is returned instead).
//
// LEGACY CARVE-OUT (kept because it IS "today's behaviour", which must survive): the
// geometry family is still
// rewritten even when the box sent NO `socketGeneration`, because server.js's
// `terminal-geometry-owner-revoked` (server.js:35219) has none and its hub client still compares the
// receiving socket's identity. The type set is OR-ed in FRONT of the field rule, so it can only ADD
// cases, never mask one — and the outbound v2 `resize`/claim carve-out is kept for the same reason
// (the relay rewrote those regardless of the field before this change).
// ---------------------------------------------------------------------------------------------

// Box -> hub: the legacy geometry family (see the carve-out above), whose `socketGeneration` must
// name the RECEIVING hub socket even when the box sent no value.
const GEOMETRY_INBOUND_TYPES = Object.freeze(new Set([
  'terminal-geometry-claim-ack-v2', 'terminal-geometry-fenced', 'terminal-geometry-owner-revoked',
]));

/** True for a hub-browser frame the legacy rule rewrote outbound (see the carve-out above). */
function _isOutboundGeometry(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type === 'terminal-geometry-claim-v2') return true;
  // A v2 resize is the other per-connection identity carrier (a legacy v1 resize has no generation).
  return msg.type === 'resize' && msg.geometryProtocolVersion === 2;
}

/** True when `msg.socketGeneration` is a finite number > 0 (the per-connection identity). */
function _carriesSocketGeneration(msg) {
  if (!msg || typeof msg !== 'object') return false;
  const generation = Number(msg.socketGeneration);
  return Number.isFinite(generation) && generation > 0;
}

/**
 * Outbound hop rewrite. Returns `msg` ITSELF unless it carries `socketGeneration` (or is a
 * legacy geometry message — see the carve-out above); otherwise a SHALLOW COPY with
 * `socketGeneration = Number(link && link.boxSocketGeneration) || 0` and, for a
 * `terminal-geometry-claim-v2` with an object `measurement`, a copied measurement whose
 * `socketGeneration` is the same value (existing behaviour, unchanged). No other field changes and
 * the input is never mutated.
 */
function _toBoxHop(link, msg) {
  if (!_carriesSocketGeneration(msg) && !_isOutboundGeometry(msg)) return msg;
  const generation = Number(link && link.boxSocketGeneration) || 0;
  const hop = { ...msg, socketGeneration: generation };
  if (msg.type === 'terminal-geometry-claim-v2' && msg.measurement && typeof msg.measurement === 'object') {
    hop.measurement = { ...msg.measurement, socketGeneration: generation };
  }
  return hop;
}

// ---------------------------------------------------------------------------------------------
// The ORIGIN STAMP a hub attaches to a relayed owner prompt.
//
// The machine where the owner's socket ENDS mints a stamp (`mintOriginStamp`) and rides it on the
// frame it forwards to the box that owns the session. A hub that is itself a RE-FORWARDER (the frame
// already carries a stamp and arrived over a machine-principal link) appends itself to `hops` and
// never re-mints — so the box can see the whole path, and `surfaceMachine` stays the owner's door.
//
// The stamp is NEVER authority: the box honours it only over a machine-principal link, and
// nothing here reads it back as one. Attaching is PURE — a frame the rule does not apply to (not a
// prompt/input type, no machine identity, no owner door) is returned ITSELF, byte-identical, which is
// what keeps an old hub / a non-owner viewer on today's wire. A stamp supplied on a frame that
// arrived over a NON-machine socket is discarded, never forwarded as provenance.
// ---------------------------------------------------------------------------------------------

// The owner-prompt types a hub stamps ("every relayed submit-prompt / input frame").
const ORIGIN_STAMP_TYPES = Object.freeze(new Set(['submit-prompt', 'input']));

/** The hub's own machine identity: the caller's injected dep, else the cached instance id. */
function _originSelfInstanceId(d) {
  const injected = _string(d && d.selfInstanceId, 160);
  if (injected) return injected;
  try {
    return _string(require('./instance-identity-access').getCachedInstanceId(), 160);
  } catch {
    // REPORT: no machine identity -> no stamp (a stamp with no surface machine is not a stamp).
    return '';
  }
}

// The three values a
// signature is bound to, read from the FRAME so the origin and the receiving box agree. `targetSessionId`
// is the frame's session id, `textSha256` is the sha256 hex of the frame's prompt text (the SAME
// `sourceTextSha256` the receiver hashes the delivered text with) and `submissionId` is the frame's
// client message id — the one id BOTH sides can read (the box's own receipt id is box-local and not
// knowable to the origin, so the "receipt id or ''" is realised as this shared id).
function _originStampBinding(msg) {
  let textSha256 = '';
  try {
    const text = typeof msg.data === 'string' ? msg.data : '';
    textSha256 = require('@memda/shared/agent-memory-source').sourceTextSha256(text);
  } catch {
    textSha256 = ''; // REPORT: an unhashable body binds an empty hash — the chain then records, never blocks
  }
  return {
    targetSessionId: _string(msg && (msg.id || msg.sessionId), 200),
    textSha256,
    submissionId: _string(msg && msg.clientMessageId, 200),
  };
}

/** The data dir this process signs with: the caller's `d.dataDir`, else CTM's own resolved data dir. */
function _originStampDataDir(d) {
  const injected = _string(d && d.dataDir, 500);
  if (injected) return injected;
  try { return String(require('./data-dir').getDataDir() || ''); }
  catch { return ''; /* REPORT: no resolvable data dir ⇒ no signature (never a throw on the relay path) */ }
}

/**
 * Attach the owner's origin stamp to a frame on its way to a box. See the block comment above.
 *
 * When this machine IS the origin (it mints) it SIGNS the stamp, and when it is a
 * RE-FORWARDER it COUNTERSIGNS over the previous leg — so the box can verify the whole chain. Signing
 * is wholly additive and NEVER blocks: with the flag off, with no key, or on a stamp shape this module
 * did not produce, the function falls back to exactly today's object (a plain mint, or a plain hop
 * append) and the frame's delivery is byte-identical.
 *
 * @param {object} msg  the hub-browser frame (caller's object is never mutated)
 * @param {{ws?: object}} ctx  the hub viewer socket ctx (`ctx.ws.auth` / `ctx.ws.clientId`)
 * @param {object} [d]  the relay's dep object; `d.selfInstanceId` overrides the cached identity,
 *                      `d.dataDir` the signing key holder
 * @returns {object}  `msg` itself when nothing changed, else a shallow copy carrying `originStamp`
 */
function attachOriginStamp(msg, ctx, d) {
  if (!msg || typeof msg !== 'object' || !ORIGIN_STAMP_TYPES.has(msg.type)) return msg;
  const self = _originSelfInstanceId(d);
  if (!self) return msg;
  const dataDir = _originStampDataDir(d);
  const sign = require('./prompt-origin-sign');
  const existing = msg.originStamp;
  const hasExisting = existing !== null && typeof existing === 'object' && !Array.isArray(existing);
  if (hasExisting && isMachinePrincipal(ctx && ctx.ws && ctx.ws.auth, { purpose: 'machine' })) {
    // A re-forward: extend the hop list, never re-mint. A list that is already full, malformed, or
    // already names this machine is passed through untouched (the box refuses an over-long one).
    const hops = Array.isArray(existing.hops) ? existing.hops : null;
    if (!hops || hops.length < 1 || hops.length >= require('./prompt-origin-stamp').MAX_HOPS
        || hops.includes(self)) return msg;
    // Countersign the previous leg when the stamp already carries one; the counter-signature
    // also appends this hop, so a successful countersign REPLACES the plain hop append below. A refusal
    // (flag off / no key / not a stamped chain) returns the input, and the plain append runs instead.
    if (Array.isArray(existing.sigs) && existing.sigs.length) {
      const countersigned = sign.countersignOriginStamp(existing, { selfInstanceId: self }, { dataDir });
      if (countersigned !== existing) return { ...msg, originStamp: countersigned };
    }
    return { ...msg, originStamp: { ...existing, hops: [...hops, self] } };
  }
  const ws = ctx && ctx.ws;
  const stamp = require('./prompt-origin-stamp').mintOriginStamp({
    auth: ws && ws.auth,
    transportKind: 'ws',
    selfInstanceId: self,
    surfaceId: ws && ws.clientId,
    deviceId: ws && ws.auth && ws.auth.deviceId,
  });
  // The origin signs. A refusal returns the stamp itself, so the object below is exactly today's.
  if (stamp) return { ...msg, originStamp: sign.signOriginStamp(stamp, _originStampBinding(msg), { dataDir }) };
  // Not an owner door: a stamp (from a non-machine socket) is never forwarded as provenance.
  if (!hasExisting) return msg;
  const dropped = { ...msg };
  delete dropped.originStamp;
  return dropped;
}

/**
 * Inbound hop rewrite. Returns `frame` ITSELF unless it carries `socketGeneration` (or is
 * a legacy geometry message — see the carve-out above); otherwise a SHALLOW COPY whose
 * `socketGeneration` names the RECEIVING hub socket and whose `upstreamSocketGeneration` preserves
 * the box's original value (added ONLY when the box actually sent one — a message the box sent
 * without a generation gets neither field). Applied at `_sendFrame` (reply routing) and at
 * `_deliverFrameDirect` / `_fanout` (content + broadcast), so every box -> hub delivery path is
 * covered per receiving socket. Never mutates `frame`.
 */
function _toHubHop(frame, ctx) {
  const carries = _carriesSocketGeneration(frame);
  if (!carries && !(frame && typeof frame === 'object' && GEOMETRY_INBOUND_TYPES.has(frame.type))) return frame;
  const hop = { ...frame, socketGeneration: Number(ctx && ctx.ws && ctx.ws.socketGeneration) || 0 };
  if (carries) hop.upstreamSocketGeneration = Number(frame.socketGeneration);
  return hop;
}

/**
 * The VIEWER-link key — one upstream link per (machine, hub socket). `clientId` and
 * `socketGeneration` are the hub-side per-connection identity (server.js's own `ws.clientId` /
 * `ws.socketGeneration`), so two tabs on the same machine get two links and therefore two box
 * deliveries. A missing ctx/ws degrades to the `':0'` suffix (the caller guards it anyway).
 */
function _viewerKey(machineId, ctx) {
  const ws = ctx && ctx.ws;
  return `${machineId}\u0000${String((ws && ws.clientId) || '')}:${Number(ws && ws.socketGeneration) || 0}`;
}

// The two relay
// type sets moved VERBATIM here when the new `view` call site pushed lib/remote-machine-link.js
// against the 1,500-line cap (tools/file-size-lint.js). The cap is never raised — an over-cap file is
// SPLIT — so they are exported from here and re-exported by remote-machine-link.js under the SAME
// names, leaving every reader byte-identical.

// Message types a hub browser sends that name a session and therefore may be relayed upstream.
// Deliberately a closed set: a type nobody classified is NOT relayed (it falls through to the
// local handler, which is the earlier behaviour for a session it does not know).
const RELAY_TYPES = Object.freeze(new Set([
  // viewing / resync
  // `terminal-bootstrap-ack` is the matched pair of `terminal-bootstrap` (the viewer's
  // receipt of the cold bootstrap) — both cross the hop, so both are relayed.
  'attach', 'view', 'keyframe-req', 'snapshot', 'terminal-bootstrap', 'terminal-bootstrap-ack', 'wake-resync', 'surface-digest-probe',
  // typing + geometry
  // `terminal-geometry-claim-v2` is a viewer's size claim for a MIRROR session — the box owns the
  // PTY, so without this the claim never crosses the hop and the box PTY keeps its spawn size. Its
  // `socketGeneration` is rewritten per hop (see the FORWARD note above).
  'input', 'resize', 'reflow', 'reconcile', 'flow', 'detach', 'interrupt-session',
  'terminal-geometry-claim-v2',
  // prompts + approvals + model. `image-deliver-now`: the viewer asks the BOX that
  // owns the session to deliver the already-uploaded draft, so the frame must cross the hop.
  // `resume-prompt-select`
  // is the resume strip's choice chip. A mirror id must reach the BOX that owns the session —
  // otherwise the hub's LOCAL handler rejects the click
  // (`resume-prompt-rejected {reason:'session_not_found',channel:'choice'}`).
  // `session-surface-preference`
  // is the Term/Conv toggle. A MIRROR id must reach the BOX that owns the session, exactly like the
  // resume chip above — otherwise the hub's LOCAL handler (`lib/ws/misc.js`) looks the id up in its
  // own `sessions` map (where a remote session never lives) and answers a false `session_not_found`.
  'submit-prompt', 'approval-resolve', 'model-change', 'image-deliver-now',
  'resume-prompt-select', 'session-surface-preference',
  // lifecycle (the hub UI routes these here; the relay just carries them)
  'park', 'wake', 'kill',
  // delivery credit (lib/ws/state-sync.js keys these by session). `frame-superseded`
  // is ack's release-only twin -- the BOX owns the session's window, so it must cross the hop like ack.
  'ack', 'frame-superseded', 'nack', 'frame-receipt',
]));

// The subset that means "this socket is viewing the session" — the first viewer of a session
// triggers the upstream attach + keyframe-req.
const VIEW_TYPES = Object.freeze(new Set([
  'attach', 'view', 'keyframe-req', 'snapshot', 'terminal-bootstrap', 'wake-resync',
]));

// Types the HUB writes to a box BEFORE the box's per-message authorization runs, so a peer-control
// rule row would be the wrong gate for them. This is MEASURED, not assumed: tests/relay-upstream-
// peer-reach.test.js drives lib/remote-machine-link.js (the real relay, injectable deps) through a
// box hello, a first view of a mirror session, a full-set view that drops it, and one frame of every
// RELAY_TYPES member, captures every `type` the link wrote upstream, and requires each one either to
// be admitted for a real peer-control principal by lib/auth-rules' own table or to be listed here.
//
// Currently EMPTY, and that is the finding: the relay's first upstream frame on both link kinds is
// its peer `client-info` (lib/remote-machine-link.js `_onHello`), and the box authorizes it like any
// other WS message — which is why the stale `rule(...)` row on `client-info` refused every relayed
// hello with `insufficient_scope`. An entry added here must name, in one
// comment line, WHERE the box handles that type before authorization.
const PRE_AUTH_UPSTREAM_TYPES = Object.freeze([]);

// The frames a viewer link writes upstream when it starts viewing a session — `_attachUpstream`'s
// body, which lives here (not in lib/remote-machine-link.js, which sits at its 1500-line cap) beside
// the type vocabulary it is built from. Order is part of the contract (tests pin it):
//
//   attach        — the bare attach. On its own it does NOT wake a `deferred` session: the box's
//                   gate bails on `!msg.autoStartRestore` (server/parts/35-cached-snapshot.js:778)
//                   and answers `session-restore-deferred{starting:false}`.
//   keyframe-req  — subscribes; it does not wake either.
//   wake          — NEW. The one shape that resumes a `deferred` session unconditionally
//                   (lib/ws/lifecycle.js:326 → server/parts/26-record-lifecycle.js:334 →
//                   server/parts/54-start-deferred.js:26), which is why the hub's view no longer
//                   sits on "⚠ Synchronizing terminal…" after a box restart.
//
// `wake` is ALREADY a RELAY_TYPES member and is deliberately NOT in VIEW_TYPES: the allowlist is
// unchanged (the "one emission added; no box-side change"). It is emitted on EVERY attach — the
// column-crash/hello replay included — because it leans on the box's own de-dup
// (`_activationStartPromise`, server/parts/54-start-deferred.js:36-38) instead of new hub-side state.
function upstreamAttachFrames(sessionId, reason) {
  return [
    { type: 'attach', id: sessionId },
    { type: 'keyframe-req', id: sessionId, requestToken: `hub-link-${sessionId}`, reason: _string(reason, 48) || 'hub-link' },
    { type: 'wake', id: sessionId },
  ];
}

// ---------------------------------------------------------------------------------------------
//
// The one-hop rule — no machine forwards a forwarded request — is enforced at six HTTP sites (all
// born of an early duplicate-forwarding incident) but NOT on the WebSocket live-terminal relay. `interceptRelay`
// relays an `attach`/`input`/`view` frame for a MIRRORED session no matter who sent it, so a PEER
// socket (another CTM's viewer/control link, a reach principal, a pool uplink) could chain A -> B -> C.
// The relay asks the two predicates below before it dials anything for a mirror id.
//
// The block below is the code VERBATIM (`isPeerSocket`), plus the log-line/throttle half of
// `noteHopRefused`. The throttle keeps the one piece of module state this file owns (a Map of the
// last-logged instant per pair); everything else here is still pure.
// ---------------------------------------------------------------------------------------------

/** One `hop_refused` log line per (peer, machine) per this window. */
const HOP_REFUSED_LOG_INTERVAL_MS = 60000;

/**
 * True when `ws` is a PEER socket — a socket accepted from another CTM rather than a browser.
 * Three stamps, any of which is enough:
 *   * `ws.peerLink` — the role the dialer declared at upgrade (`server/parts/27-state-sync.js`
 *     handleUpgrade: `ws.peerLink = peerLinkOf(req)`, the only two values `'control'` / `'viewer'`);
 *   * the `peer-control` auth scope (a Set from lib/auth-context.js, or an array from a test/other
 *     auth source);
 *   * a reach grant (`auth.source === 'reach-grant'` / `auth.transport === 'reach'`,
 *     lib/auth-context.js resolveReachPrincipal) or a pool uplink (`auth.source === 'pool-uplink'`).
 * A browser socket carries none of these — no `peerLink`, no `peer-control` scope.
 */
function isPeerSocket(ws) {
  if (!ws) return false;
  if (ws.peerLink === 'control' || ws.peerLink === 'viewer') return true;
  const auth = ws.auth || {};
  const s = auth.scopes;
  if (s instanceof Set ? s.has('peer-control') : Array.isArray(s) && s.includes('peer-control')) return true;
  return auth.source === 'reach-grant' || auth.transport === 'reach' || isMachinePrincipal(auth, { purpose: 'machine' });
}

/** The exact line, one per refusal that survives the throttle. */
function hopRefusedLogLine(peer, machine, type) {
  return `[remote-link] hop_refused peer=${peer} machine=${machine} type=${type}`;
}

// `${peer}\u0000${machine}` -> the `now` of the last line logged for that pair.
const _hopRefusedLoggedAt = new Map();

/**
 * Throttle: true when this (peer, machine) refusal line is DUE (never logged, or the last line
 * is at least `windowMs` old). The caller's COUNTER increments on every refusal regardless — only the
 * log is throttled. `now` is the caller's injected clock (`d.now()`), so a test drives both the window
 * and the counter with no real time. A non-finite `now` logs (throttling needs a comparable instant).
 */
function shouldLogHopRefused(peer, machine, now, windowMs = HOP_REFUSED_LOG_INTERVAL_MS) {
  const key = `${_string(peer, 160)}\u0000${_string(machine, 160)}`;
  const at = Number(now);
  const last = _hopRefusedLoggedAt.get(key);
  if (Number.isFinite(at) && last != null && at - last < windowMs) return false;
  _hopRefusedLoggedAt.set(key, Number.isFinite(at) ? at : 0);
  return true;
}

/** Test seam: the throttle map is module state and must never leak between tests. */
function resetHopRefusedThrottle() {
  _hopRefusedLoggedAt.clear();
}

/**
 * The link refresh a
 * HOST RESUME triggers — the link half of the same "recycle what lived through the sleep" rule
 * bin/box-forward.js applies to its ssh child.
 *
 * The census is the reason it is not enough to wait: a socket that lived through the suspension
 * is dead at both ends (a box kept retransmitting into a sleeping hub and backed its timer off, so
 * its ssh only died well after the wake), while the link's own recovery is a full-jitter backoff
 * (cap 30 s) or a 15 s heartbeat. On resume, per non-closed link: `attempts = 0` (a fresh start);
 * a PENDING reconnect timer is cleared and the dial taken NOW (the sleep already paid that wait);
 * a READY link is force-reconnected through `forceReconnect` — the SAME path the two-missed-pings
 * heartbeat uses, so no link state is duplicated here. A closed link is untouched.
 *
 * DI'd on purpose: this module still holds no link map, no timer and no dep singleton — the caller
 * passes its own `_links` / `_dial` / `_forceReconnect` / `_d`, and requires nothing back
 * (lib/** stays acyclic). The ONE process-wide interval stays in lib/host-suspend-watch.js; this
 * function only subscribes the caller's module-load wiring to it.
 *
 * @param {{links: Map, dial: Function, forceReconnect: Function, deps: Function}} wiring
 * @returns {(overrides?: object) => number} bound `refreshLinksOnResume(deps)`: how many links it
 *   (re)dialled. Exported by lib/remote-machine-link.js and driven by its test with injected deps.
 */
function wireLinkResumeRefresh({ links, dial, forceReconnect, deps }) {
  function refreshLinksOnResume(overrides) {
    const d = deps(overrides);
    let refreshed = 0;
    for (const link of links.values()) {
      if (!link || link.closed) continue;
      link.attempts = 0;
      if (link.reconnectTimer) {
        try { d.clearTimeoutFn(link.reconnectTimer); } catch { /* expected: the injected timer is already gone */ }
        link.reconnectTimer = null;
        dial(link, d);
      } else if (link.ready) {
        forceReconnect(link, d);
      } else {
        continue; // idle / dialing / never opened: nothing to refresh (the attempts reset is the whole effect)
      }
      refreshed += 1;
    }
    return refreshed;
  }
  // Subscribed ONCE, at the caller's module load: the links live as long as the process, so nothing
  // ever unsubscribes. This is also what starts the process-wide detector (its only, unref'd timer).
  suspendWatch.onResume(() => { refreshLinksOnResume(); });
  return refreshLinksOnResume;
}

/** Full-jitter backoff: `random() * min(cap, base * 2^attempt)`. */
function backoffDelayMs(attempt, d) {
  const base = Number(d?.backoffBaseMs || BACKOFF_BASE_MS) || BACKOFF_BASE_MS;
  const cap = Number(d?.backoffCapMs || BACKOFF_CAP_MS) || BACKOFF_CAP_MS;
  const ceiling = Math.min(cap, base * (2 ** Math.max(0, attempt)));
  const random = typeof d?.random === 'function' ? d.random : Math.random;
  return Math.max(0, Math.floor(random() * ceiling));
}

/**
 * The note a box's own `hello` makes, as a promise that ALWAYS settles.
 *
 * A CONTROL link that is not a reach leg gets `d.noteLinkHello` — the registry records `reachable`
 * for this machine on the very path the forward uses, which is what lets the catalog seed its live
 * session list instead of refusing it `machine_unreachable` until the next probe sweep. A viewer or
 * reach leg gets `d.notePlannedRestartEnded`: the proof of life that ends a planned-restart hold,
 * and nothing else. ONE name per case, resolved by the link kind alone — never by which names the
 * caller happened to wire, so production carries no seam whose only job is keeping a test green.
 *
 * DI'd like the resume refresh above: the caller's reach test and report arrive as arguments, so
 * this module still holds no link map and requires nothing back (lib/** stays acyclic).
 *
 * When the caller passes the `hello` `frame`, its `incarnation`/`hostBootAt`
 * are classified here too, BEFORE the hold-ender runs — see the inline note below.
 */
function noteHelloNote(d, link, { isReach, report, frame } = {}) {
  const id = _string(link && link.machineInstanceId, 160);
  const notify = typeof report === 'function' ? report : () => {};
  const observe = !!(link && link.kind === 'control' && !isReach);
  const name = observe ? 'noteLinkHello' : 'notePlannedRestartEnded';
  const failed = (error) => notify(`link ${id}: ${name} note failed: ${error?.message || error}`);
  // Classify the BOX's
  // incarnation on its machine-link `hello` BEFORE the hold-ender below runs — the watch reads the
  // still-open planned-restart hold so a planned restart writes no extra transition row. Fully
  // wrapped: a classification fault must never reach a handshake that just came back.
  if (frame) {
    try {
      require('./machine-incarnation-watch').noteIncarnation(id, {
        incarnation: frame.incarnation,
        hostBootAt: frame.hostBootAt,
      });
    } catch (error) {
      notify(`link ${id}: noteIncarnation failed: ${error?.message || error}`); // REPORT, never throw
    }
  }
  if (observe) _noteBoxLinked();
  try {
    const pending = d[name](link.machineInstanceId, {});
    return pending && typeof pending.catch === 'function' ? pending.catch(failed) : Promise.resolve();
  } catch (error) {
    failed(error); // REPORT: a sync throw must not escape into a handshake that just came back
    return Promise.resolve();
  }
}

/**
 * The hub holds the same sleep
 * assertion it asks the boxes to hold. The decision was reversed after the
 * hub slept for long stretches on AC and every box lost it each time.
 *
 * Called from the one place that already knows "this is a CONTROL, non-reach hello" (`observe`,
 * above) — the hub side of the same handshake lib/hub-bridge-box.js's box side answers. Required
 * lazily and wrapped: lib/box-keep-awake.js is documented never to throw, and a power assertion is
 * in no case allowed to reach a handshake that just came back.
 */
function _noteBoxLinked() {
  try {
    require('./box-keep-awake').noteBoxLinked();
  } catch {
    // expected: a power assertion is a side note to the handshake, never part of its contract
  }
}

/**
 * Does the catalog seed have to WAIT for the hello note?
 *
 * Only when the verdict the catalog gates on (`row.health`) is not yet `reachable` — that is exactly
 * the window the live bug lived in (the link reopened, the registry still said
 * `unknown`, and `onLinkReady` refused the seed `machine_unreachable` until a later probe). An
 * already-reachable machine has nothing to wait for: its note can only move `lastSeenAt`, so the
 * seed's own gate passes on the verdict in hand and the kick-off stays SYNCHRONOUS, exactly as it was
 * before this change (the reconnect path's `list` must not be pushed a turn later for no reason).
 *
 * An unreadable row is read as "not reachable" — the conservative direction: wait for the observation.
 */
function helloSeedWaitsForNote(d, machineId) {
  try {
    const row = typeof d.machineRow === 'function' ? d.machineRow(machineId, d) : null;
    return !(row && String(row.health || '') === 'reachable');
  } catch {
    return true; // expected: no readable row means "no verdict yet", which is the waiting case
  }
}

/**
 * `ctmSessionId` is the spelling the box's per-conversation broadcasts use (`conversation-updated`,
 * `session-image-refs-updated` — server.js:9165/9192), so reading only `id`/`sessionId` dropped
 * every one of them on the floor at :811. All three spellings name the same session.
 */
function _frameSessionId(frame) {
  if (!frame || typeof frame !== 'object') return '';
  return _string(frame.id || frame.sessionId || frame.ctmSessionId, 200);
}

module.exports = {
  BACKOFF_BASE_MS,
  BACKOFF_CAP_MS,
  RELAY_TYPES,
  VIEW_TYPES,
  PRE_AUTH_UPSTREAM_TYPES,
  upstreamAttachFrames,
  _string,
  sessionIdsOf,
  noteHelloNote,
  helloSeedWaitsForNote,
  _frameSessionId,
  isPeerSocket,
  HOP_REFUSED_LOG_INTERVAL_MS,
  hopRefusedLogLine,
  shouldLogHopRefused,
  resetHopRefusedThrottle,
  wireLinkResumeRefresh,
  GEOMETRY_INBOUND_TYPES,
  _isOutboundGeometry,
  _carriesSocketGeneration,
  _toBoxHop,
  _toHubHop,
  ORIGIN_STAMP_TYPES,
  attachOriginStamp,
  _viewerKey,
  backoffDelayMs,
};
