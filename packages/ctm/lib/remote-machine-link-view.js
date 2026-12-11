'use strict';

// The PURE planner behind the hub relay's per-`view` reconcile.
//
// The bug it fixes: the hub relay never released the mirror ids a browser stopped declaring
// and never forwarded a `view` upstream, so the box's full-set `handleView` kept every session the
// hub socket had EVER touched as an implied view — and park read that union as `isActiveTab`
// forever, which is why a Resume was refused with `live_session_cap` while nothing was on screen.
//
// The planner answers, for ONE browser `view` frame, one entry per machine: which of this socket's
// declared ids to KEEP (the box pushes frames for those), which of the ids it previously viewed on
// that machine to DROP (releaseViewer — the box stops pushing), and the full-set `view` frame to
// send upstream. It is level-triggered: the upstream frame always carries the WHOLE declared
// set for that machine, so a lost or reordered frame converges at the next declaration.
//
// Pure by construction: no module state, no timers, no I/O — the caller (remote-machine-link.js's
// `_reconcileView` owns every side effect. Nothing here adds a TTL or a sweep.
//
// This module also
// adds ONE side-effecting helper beside the planner — `reassertViewOnStrayFrame` — because the
// relay's `_fanout` silent return (no viewer for the session) is what let the box keep streaming a
// session this link released: the box's view set only grows, so a `view` that never arrived leaves
// it pushing forever. The helper counts the stray frame and re-asserts the link's last full-set
// `view` at most once per REASSERT_INTERVAL_MS. Its I/O is the caller's own `_sendUpstream`, handed
// in through `d.sendUpstream` — this module never requires remote-machine-link.js back (acyclic).
//
// The hub relay bootstrap-reply route extends that same helper: a stray frame the box sends
// only to the client that asked — a terminal-bootstrap handshake reply (`BOOTSTRAP_REPLY_TYPES`) —
// is DELIVERED to the link's own page socket (`link.viewerCtx`) instead of being discarded because a
// tab switch released that session's viewer entry mid-handshake, and every non-content stray frame is
// counted by type instead of vanishing silently.

const relayDiag = require('./relay-diagnostics');
const { _string, sessionIdsOf, isPeerSocket } = require('./remote-machine-link-helpers');
const linkUsage = require('./remote-link-usage');

// The two CONTENT frame types (the relay's own RELAYED_CONTENT_FRAME_TYPES). Spelled out here
// rather than imported: the relay requires THIS module, so the literal pair is the only way to keep
// the edge one-way.
const CONTENT_FRAME_TYPES = Object.freeze(['frame', 'frame-v2']);
const REASSERT_INTERVAL_MS = 2000;

// The box's
// terminal-bootstrap HANDSHAKE REPLIES. Each is unicast by the box to the ONE client that asked
// (`wsOutbound._wsSend(client, …)`: server/init/09.js:54 `terminal-bootstrap-ready`, :93
// `terminal-bootstrap-flush-complete`; server/parts/36-image-delivery.js:44
// `terminal-bootstrap-failed`; `terminal-bootstrap-result` beside them) and every one is `s2c`
// (public/js/protocol.js:703-722). On the hub the asking client is the page socket that owns the
// VIEWER link (`link.viewerCtx` — `_newLink`/`releaseSocket` in lib/remote-machine-link.js), so the
// relay can always deliver the reply to its one requestor even after the page's full-set `view`
// released that session's viewer entry (a tab switch mid-handshake).
//
// `terminal-route-rebootstrap` (protocol.js:768, the route-dead remedy) is the same class: the box
// unicasts it — server/parts/36-image-delivery.js:139 `wsOutbound._wsSend(ws, …)`, called from
// lib/attachment-reconciler-wiring.js:262 with the ONE reporting socket — and the page handles it
//
const BOOTSTRAP_REPLY_TYPES = Object.freeze([
  'terminal-bootstrap-result',
  'terminal-bootstrap-ready',
  'terminal-bootstrap-flush-complete',
  'terminal-bootstrap-failed',
  'terminal-route-rebootstrap',
]);

/** A trimmed, deduped id list (the same shape `sessionIdsOf` yields for `view`). */
function _ids(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list.slice(0, 64)) {
    const id = _string(raw, 200);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** The machine a mirror names, or '' when the id has no mirror (a LOCAL session). */
function _machineOf(mirror) {
  return _string(mirror && typeof mirror === 'object' && mirror.machineInstanceId, 160);
}

/**
 * Pure planner: what each of ctx's viewer links must do for one browser `view` frame.
 * @param {object}   msg              the browser frame: {ids?:string[], shownIds?:string[], activeId?:string}
 * @param {object[]} ownedLinks       links with kind==='viewer' && viewerCtx===ctx (any machine)
 * @param {(id:string)=>({machineInstanceId:string}|null)} mirrorFor
 * @param {object}   ctx              the hub socket ctx (identity only; never mutated)
 * @returns {Array<{machineInstanceId:string, link:object|null,
 *                  keep:string[], drop:string[], shown:string[]|null, activeId:string}>}
 *   One entry per machine in (ownedLinks' machines ∪ machines of declared mirror ids).
 *   keep    = declared ids (msg.ids, deduped, ≤64 via sessionIdsOf) whose mirror is on that machine
 *   drop    = ids in link.viewers whose viewer set contains ctx, minus keep
 *   shown   = Array.isArray(msg.shownIds) ? shownIds ∩ that machine's mirrors : null
 *   activeId= keep.includes(msg.activeId) ? msg.activeId : ''
 *   link    = the owned link for that machine, or null (caller opens it with _ensureViewerLink)
 */
function planViewReconcile(msg, ownedLinks, mirrorFor, ctx) {
  const lookup = typeof mirrorFor === 'function' ? mirrorFor : () => null;
  const links = (Array.isArray(ownedLinks) ? ownedLinks : []).filter((l) => l && l.kind === 'viewer');
  const declared = sessionIdsOf({ type: 'view', ids: msg && msg.ids });
  // A hidden hub window declares `shownIds` with no `ids`: those are the sessions still on
  // screen, so their machines need an entry even when no frame is being delivered for them.
  const shownDeclared = Array.isArray(msg && msg.shownIds) ? _ids(msg.shownIds) : null;
  const activeRaw = _string(msg && msg.activeId, 200);

  // Machines, in first-seen order: this socket's own viewer links, then any machine a declared
  // mirror id belongs to (so a FIRST declaration still gets an entry for its machine).
  const machines = [];
  const add = (machineId) => { if (machineId && !machines.includes(machineId)) machines.push(machineId); };
  for (const l of links) add(_machineOf(l));
  for (const id of declared) add(_machineOf(lookup(id)));
  for (const id of shownDeclared || []) add(_machineOf(lookup(id)));

  return machines.map((machineInstanceId) => {
    const link = links.find((l) => _machineOf(l) === machineInstanceId) || null;
    const keep = declared.filter((id) => _machineOf(lookup(id)) === machineInstanceId);
    const drop = [];
    if (link && link.viewers && typeof link.viewers.forEach === 'function') {
      for (const [id, viewers] of link.viewers) {
        if (viewers && typeof viewers.has === 'function' && viewers.has(ctx) && !keep.includes(id)) drop.push(id);
      }
    }
    const shown = shownDeclared
      ? shownDeclared.filter((id) => _machineOf(lookup(id)) === machineInstanceId)
      : null;
    return {
      machineInstanceId,
      link,
      keep,
      drop,
      shown,
      activeId: keep.includes(activeRaw) ? activeRaw : '',
    };
  });
}

/**
 * The box streamed a CONTENT frame for a session this link declares no viewer for, so
 * the box still believes this hub socket shows it. Count the stray frame; then re-assert the link's
 * last full-set `view` — level-triggered and idempotent on the box — at most once per
 * REASSERT_INTERVAL_MS per link, so a divergence a lost `view` left behind lasts ≤ 2 s plus one RTT.
 *
 * Only `frame` / `frame-v2` mean "the box thinks you watch it": every other type goes to the
 * handshake-reply path below (and still returns false unless the reply was actually delivered).
 * `d.sendUpstream` is the relay's own `_sendUpstream` (the same send the reconcile uses) and `d.now`
 * its clock; both are injected, so this is testable with no socket.
 *
 * A NON-content stray frame is no longer invisible either. A terminal-bootstrap handshake
 * reply (BOOTSTRAP_REPLY_TYPES) is DELIVERED to the link's own page socket — `link.viewerCtx`, the one
 * hub page that owns this viewer link — through the relay's own `_sendFrame`, handed in as `sendFrame`
 * (5th argument) or `d.sendFrame`; a frame the box sends only to its requestor must not be discarded
 * because that page's next full-set `view` happened to release the session mid-handshake (the page's
 * bootstrap client then sat in `await-ready` until its 12 s attempt deadline). A CONTROL link is
 * shared by many sockets and has no owner, so its replies keep today's drop. Every non-content stray
 * frame is counted by type (`relayDiag.noteStrayNoViewer`), delivered or not.
 *
 * @returns {boolean} true when `link.lastView` was re-sent upstream, or when a handshake reply was
 *   handed to `link.viewerCtx`
 */
function reassertViewOnStrayFrame(link, frame, sessionId, d, sendFrame) {
  const strayType = frame && typeof frame === 'object' ? _string(frame.type, 64) : '';
  if (!strayType) return false; // not a protocol frame: the caller's plain return, as before
  if (!CONTENT_FRAME_TYPES.includes(strayType)) return _deliverStrayHandshakeReply(link, frame, sessionId, strayType, d, sendFrame);
  const now = d.now();
  relayDiag.noteFrameNoViewer({ machineInstanceId: link && link.machineInstanceId, sessionId, now });
  const view = link && link.lastView;
  if (!view || typeof d.sendUpstream !== 'function') return false;
  if (Number.isFinite(link.lastViewReassertAt) && now - link.lastViewReassertAt < REASSERT_INTERVAL_MS) return false;
  // Armed only by a re-assert that CROSSED: a link still dialing (`_sendUpstream` → false) retries on
  // its next stray frame, and its hello replay (the relay's `_onHello`) sends `lastView` anyway.
  if (!d.sendUpstream(link, view, d)) return false;
  link.lastViewReassertAt = now;
  relayDiag.noteFrameReasserted();
  return true;
}

/**
 * A NON-content frame arrived for a session this link declares no viewer for. If it is one
 * of the box's terminal-bootstrap handshake replies and the link is a VIEWER link, it is handed to
 * `link.viewerCtx` — the one hub page socket that owns this viewer link, and so the only client the
 * box could have been answering. Delivery goes through the relay's own `_sendFrame`, injected either
 * as the 5th argument or as `d.sendFrame`, so this is testable with no socket. Every such frame is
 * counted by type (`count`), and the delivered ones also raise `delivered`.
 *
 * @returns {boolean} true when the frame was handed to `link.viewerCtx`
 */
function _deliverStrayHandshakeReply(link, frame, sessionId, type, d, sendFrame) {
  const send = typeof sendFrame === 'function' ? sendFrame : (d && typeof d.sendFrame === 'function' ? d.sendFrame : null);
  const owner = link && link.kind === 'viewer' ? link.viewerCtx : null;
  const deliver = !!owner && !!send && BOOTSTRAP_REPLY_TYPES.includes(type);
  relayDiag.noteStrayNoViewer({ machineInstanceId: link && link.machineInstanceId, sessionId, type, delivered: deliver, now: d.now() });
  if (deliver) send(owner, frame, d);
  return deliver;
}

// Hub desktop parity: the hub
// accepts at most ONE `relay-prewarm` per (box, page socket) per PREWARM_THROTTLE_MS. The page keeps
// its own 10 s per-box throttle (public/js/core/relay-prewarm.js); this one bounds the hub whoever asks.
const PREWARM_TYPE = 'relay-prewarm';
const PREWARM_THROTTLE_MS = 5000;

/**
 * the page hovered or keyboard-focused a session row/tab. If the id is a MIRROR (a box session),
 * make sure THIS page socket's viewer link to that box is up — `ensureViewerLink` is the relay's own
 * `_ensureViewerLink`, handed in so this module never requires remote-machine-link.js back — and,
 * when nobody views anything on it yet, hold `warm` with a FRESH 15 min deadline.
 *
 * Ignored (and still claimed, so the frame never reaches the local handler): a local id, a peer
 * socket (the one-hop rule: no CTM dials on a forwarded request), the flag off, or a repeat inside the
 * per-(box, socket) throttle. The throttle ledger lives on the socket object itself (like the relay's
 * `_remoteRelayCloseHooked`), so it dies with the socket and this module keeps no state of its own.
 * @returns {true} always — the type is ours either way
 */
function prewarmViewerLink(ctx, msg, d, ensureViewerLink) {
  try {
    const id = _string(msg && (msg.id || msg.sessionId), 200);
    const ws = ctx && ctx.ws;
    if (!id || !ws || isPeerSocket(ws) || !linkUsage.parityEnabled(d.env)) return true;
    const mirror = typeof d.mirrorFor === 'function' ? d.mirrorFor(id) : null;
    const machine = _string(mirror && mirror.machineInstanceId, 160);
    if (!machine) return true; // a LOCAL session: nothing to dial
    const now = Number(d.now());
    if (!(ws._relayPrewarmAt instanceof Map)) ws._relayPrewarmAt = new Map();
    const last = ws._relayPrewarmAt.get(machine);
    if (last != null && now - last < PREWARM_THROTTLE_MS) return true;
    ws._relayPrewarmAt.set(machine, now);
    const link = typeof ensureViewerLink === 'function' ? ensureViewerLink(mirror, ctx, d) : null;
    if (link && !linkUsage.hasViewers(link)) linkUsage.holdWarm(link, d, { refresh: true });
  } catch (error) {
    // REPORT, then stay handled: a prewarm is a latency bonus, and a fault in it must never reach
    // the local handler or break the socket's message loop.
    try { if (d && d.log && typeof d.log.warn === 'function') d.log.warn(`[machine-link] relay-prewarm failed: ${error && error.message}`); } catch { /* expected: the log itself may be the thing that is gone */ }
  }
  return true;
}

module.exports = { planViewReconcile, reassertViewOnStrayFrame, prewarmViewerLink, REASSERT_INTERVAL_MS, BOOTSTRAP_REPLY_TYPES, PREWARM_TYPE, PREWARM_THROTTLE_MS };
