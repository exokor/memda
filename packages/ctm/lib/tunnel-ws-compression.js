'use strict';
// Compress only what the Dev Tunnel service meters. Context takeover with a
// 32 KB window is where most of the win comes from: terminal-tail frames are near-identical
// screens, so the compressor must be able to reference the previous frame.
const TUNNEL_WS_PER_MESSAGE_DEFLATE = Object.freeze({
  zlibDeflateOptions: Object.freeze({ level: 3, memLevel: 8 }),
  serverNoContextTakeover: false,
  clientNoContextTakeover: true,
  serverMaxWindowBits: 15,
  threshold: 0,
  concurrencyLimit: 10,
});
// Deletes the client's permessage-deflate offer unless the upgrade arrived through a Dev
// Tunnel, so the shared WebSocketServer never negotiates compression for a local/tailnet
// socket. The PREDICATE decides, not the Host header: it is called as
// `isTunnelHost(host, req)` so a caller can classify the whole request — the observed tunnel
// upgrade carries Host: localhost and names the
// tunnel in x-forwarded-host, which a Host-only test can never see. Returns true when the
// offer is kept.
function admitTunnelCompressionOffer(req, isTunnelHost) {
  const host = req && req.headers ? req.headers.host : undefined;
  if (!(typeof isTunnelHost === 'function' ? isTunnelHost(host, req) : isTunnelHost)) {
    if (req && req.headers) delete req.headers['sec-websocket-extensions'];
    return false;
  }
  return true;
}

// `x-ctm-peer-link` is the role a hub→box dial
// declares for itself, and `x-ctm-caps` the capabilities it declares at upgrade. Both are read at
// the SAME upgrade the deflate predicate above runs in, so one request object answers all three
// questions.
//
// The role header is ADVISORY: it never changes auth, rules or scopes. Its only two readers are
// this module's deflate admission (a peer link is a cross-machine link even when its socket looks
// local) and the viewer opt-out below. Spoofing it can only cost the spoofer CPU or its own
// session list.
const PEER_LINK_HEADER = 'x-ctm-peer-link';
const CAPS_HEADER = 'x-ctm-caps';
const CAPS_QUERY = 'caps';
// The phone's contentless-poke capability (`?caps=sessions-poke`).
const SESSIONS_POKE_CAP = 'sessions-poke';
const CAP_TOKEN = /^[a-z0-9-]{1,32}$/;
const CAP_MAX = 8;

/**
 * The caller-declared role of this peer link — `'control'` | `'viewer'` | `''`.
 *
 * Exact match only: any other value (an array from a duplicated header, an unknown word, undefined)
 * is "no claim made", which is exactly today's behaviour for a local browser socket.
 */
function peerLinkOf(req) {
  const raw = req && req.headers ? req.headers[PEER_LINK_HEADER] : undefined;
  return raw === 'control' || raw === 'viewer' ? raw : '';
}

/** `?caps=a,b` — the browser lane declares its capabilities in the query string. */
function _capsFromQuery(req) {
  const rawUrl = req && typeof req.url === 'string' ? req.url : '';
  const queryStart = rawUrl.indexOf('?');
  if (queryStart < 0) return '';
  return new URLSearchParams(rawUrl.slice(queryStart + 1)).get(CAPS_QUERY) || '';
}

/**
 * The capabilities a socket declares at upgrade — the union of `?caps=a,b` (browser) and the
 * `x-ctm-caps: a,b` header (peer). Tokens are `[a-z0-9-]{1,32}` and at most CAP_MAX survive; a
 * token that fails the shape is dropped rather than sanitized, so a caller cannot smuggle a
 * separator or an empty capability into the set. Nothing here consumes the result — the sessions
 * fan-out is the first reader — but the parse is pinned here so both lanes agree on it.
 */
function capsOf(req) {
  const header = req && req.headers ? req.headers[CAPS_HEADER] : undefined;
  const declared = `${_capsFromQuery(req)},${typeof header === 'string' ? header : ''}`;
  const caps = new Set();
  for (const token of declared.split(',')) {
    if (!CAP_TOKEN.test(token)) continue;
    caps.add(token);
    if (caps.size >= CAP_MAX) break;
  }
  return caps;
}

/**
 * Does this socket want the `sessions` broadcast? A VIEWER peer link does not — the hub's
 * viewer links each carry one session's frames, so a full catalog on every broadcast is pure
 * tunnel cost. Such a socket is unchanged in every other respect: it still gets the solicited
 * `list` reply (which carries the delta cursor), so a viewer that wants the catalog can ask.
 * An untagged socket (`peerLink === ''`/undefined) is a browser and is unaffected.
 *
 * A socket that declared `sessions-poke` does not want it either. The phone pulls its list
 * incrementally from `/api/sessions/standup?since=` and throws the broadcast away, so the full
 * catalog per flush is pure tunnel cost for it; it is answered with a contentless
 * `sessions-changed` poke instead (`wantsSessionPoke`, sent by
 * server/parts/46-heartbeat-token.js). Capability negotiation, never a flag: an old phone
 * declares nothing and is byte-identically served as today.
 */
function wantsSessionList(ws) {
  if (ws && ws.peerLink === 'viewer') return false;
  const caps = ws && ws.ctmCaps;
  return !(caps && typeof caps.has === 'function' && caps.has(SESSIONS_POKE_CAP));
}

/**
 * Does this socket want the contentless `{"type":"sessions-changed"}` poke after a catalog
 * flush? Exactly the sockets `wantsSessionList` now excludes by capability — the phone. A socket
 * that declared nothing (every existing browser, old phone, hub peer) returns false, so no frame is
 * invented for a receiver that never asked for one.
 */
function wantsSessionPoke(ws) {
  const caps = ws && ws.ctmCaps;
  return !!(caps && typeof caps.has === 'function' && caps.has(SESSIONS_POKE_CAP));
}

module.exports = {
  TUNNEL_WS_PER_MESSAGE_DEFLATE,
  admitTunnelCompressionOffer,
  PEER_LINK_HEADER,
  CAPS_HEADER,
  SESSIONS_POKE_CAP,
  peerLinkOf,
  capsOf,
  wantsSessionList,
  wantsSessionPoke,
};
