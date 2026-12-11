'use strict';

// The peer diet's ONE
// source of truth, shared by the box's outbound diet (server/parts/01-ws-outbound.js `_wsSend`) and
// the hub-side consistency test (tests/peer-link-frame-policy.test.js).
//
// The box fans every broadcast out to every socket, the hub's peer links included. Most of those
// frames name no session and the hub's relay (lib/remote-machine-link.js `_onUpstreamFrame`)
// consumes a session-less frame only when its type is one it ROUTES; any other one is reported
// unrouted and dropped (`_reportUnroutedOnce` at the end of that handler). In one observed run,
// `session-activity` alone spent a steady stream of tunnel bandwidth on frames the hub throws away.
//
// This module holds the hub-side half of that contract -- the exact types the hub routes
// without a session id -- so the box can stop sending the rest. The consistency test drives the
// REAL hub handler with every type in the set and fails if either side moves alone.

/**
 * The session-less frame types the hub's relay (lib/remote-machine-link.js `_onUpstreamFrame`)
 * routes instead of reporting unrouted. Exactly the session-less branches of that handler, in source
 * order -- the `frame.type === ...` branches still inline in `_onUpstreamFrame` plus the two routed
 * through lib/remote-machine-link-sinks.js `route()` (the extraction that keeps that file under its
 * 1,500-line cap; the sinks module's own two types are read by the consistency test below).
 *
 * Added:
 * `review-projects-updated`. The box now sends a box's Review-registry change to peer sockets as the
 * SLIM, session-less shape `{type, generatedAt, count}` (server/parts/52-restart-guard.js
 * `_broadcastReviewProjectsUpdated` -- no `changed` paths, so no 16 KB frame), and the hub routes it
 * to its per-machine sink instead of reporting it unrouted.
 *
 * Added:
 * `owner-asks` -- a machine's whole-set snapshot of the open owner asks (`{type, machine,
 * machineName, bootId, seq, at, asks, truncated}`), one frame per change / per control-socket open /
 * every 30 s, session-less by construction. The hub routes it to its per-machine store instead of
 * reporting it unrouted.
 *
 * Added: `phone-pairing` —
 * the holder's whole-set snapshot of its own pairing queue (`{type, machine, machineName, bootId, seq,
 * at, facts, pending, truncated}`), one frame per queue change / per control-socket open / every 15 s,
 * session-less by construction. Without this entry the box's outbound choke point (`_wsSend`) drops the
 * new frame, silently killing the push. The hub-side route is added alongside.
 */
const PEER_SESSIONLESS_CONSUMED = Object.freeze(new Set([
  'hello',
  'sessions',
  'sessions-delta',
  'server-restarting',
  'review-projects-updated',
  'owner-asks',
  'owner-presence', // owner-presence: the box's presence frame rides UP its inbound control socket
  'phone-pairing', // The holder's pairing-queue snapshot
  'terminal-protocol-incompatible',
  'auth-error',
  'hub-bridge-request',
]));

/**
 * Does a hub peer link drop this frame at the box's outbound choke point?
 *
 * True iff the socket declared a peer role (`peerLink` is truthy -- `'control'` or `'viewer'`, the
 * only two values lib/tunnel-ws-compression.js `peerLinkOf` ever stamps), the message names NO
 * session (`sessionId` as `_wsSend` already derives it), and its type is not one the hub consumes
 * session-lessly. A browser socket (no peer link) is never affected, and neither is any message
 * that names a session -- the hub relays those.
 */
function peerLinkDropsFrame(peerLink, type, sessionId) {
  if (!peerLink) return false;
  if (sessionId) return false;
  return !PEER_SESSIONLESS_CONSUMED.has(String(type));
}

module.exports = {
  PEER_SESSIONLESS_CONSUMED,
  peerLinkDropsFrame,
};
