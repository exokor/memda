'use strict';

// The WIRE-FACING half of the bounded peer-traffic counter.
//
// lib/peer-traffic-accounting.js owns the counter and its closed vocabularies. This module owns the
// two things a REAL transport boundary needs and nothing else:
//
//   1. A CLOSED frame-type -> (domain, kind) factory (`classifyFrame`). Classification reads the
//      ALREADY-KNOWN frame-type string and nothing else: no body, no regex over content, no session
//      id, no URL and no payload ever reaches a counter. An unknown type is `control`/`data`, so a
//      caller cannot invent a private counter bucket by minting a new type string.
//   2. Note wrappers that measure the ACTUAL encoded bytes the caller is about to write (or has just
//      read): `noteEncodedFrame` for a peer socket frame, `noteSocketFrame` for a hub/peer websocket
//      whose identity is the TRUSTED `ws.auth` principal. Neither re-serializes, retains the payload,
//      throws, or changes a sender's outcome — a malformed note is a dropped diagnostic.
//
// This module only classifies and measures: it NEVER sends. The raw peer send stays in
// lib/remote-machine-link.js's own admitted lane (`_sendUpstream`), which serializes ONCE, sends, then
// calls `noteEncodedFrame` with those exact bytes — never retries, re-labels a peer or swallows a
// transport failure.
//
// The counter itself is the process singleton (`getProcessAccounting`), so every boundary in this
// process adds to the SAME bounded map (<= 64 peers + ONE overflow row). Nothing here is a policy or
// an optimization: it measures, and only measures.

const { getProcessAccounting, noteProcessTraffic } = require('./peer-traffic-accounting');

// The same id bound the counter (and lib/hub-bridge-mesh.js) uses: a peer id is a machine instance
// id, never a URL and never a payload.
const MAX_PEER_ID_LENGTH = 200;

// The closed CLASSES. Each is a frozen singleton, so a caller cannot mutate a counter identity and
// `classifyFrame` allocates nothing on the hot path.
const CONTROL_DATA = Object.freeze({ domain: 'control', kind: 'data' });
const CONTROL_CHECKPOINT = Object.freeze({ domain: 'control', kind: 'checkpoint' });
const CATALOG_FULL = Object.freeze({ domain: 'catalog', kind: 'full' });
const CATALOG_DELTA = Object.freeze({ domain: 'catalog', kind: 'delta' });
const TERMINAL_DATA = Object.freeze({ domain: 'terminal', kind: 'data' });
const HISTORY_DATA = Object.freeze({ domain: 'history', kind: 'data' });
const ASSETS_DATA = Object.freeze({ domain: 'assets', kind: 'data' });
const HEALTH_CHECKPOINT = Object.freeze({ domain: 'health', kind: 'checkpoint' });

// The EXACT frame types the peer lanes carry, each pinned to its (domain, kind). `frame-v2` is the v2
// relay content frame this repo's hub/box lane actually speaks (lib/remote-machine-link.js's
// RELAYED_CONTENT_FRAME_TYPES, {'frame','frame-v2'}), so the terminal family names it beside the v1
// `frame` — otherwise the busiest terminal frame on the lane would land in the `control` bucket.
const FRAME_CLASSES = Object.freeze({
  sessions: CATALOG_FULL,
  'sessions-delta': CATALOG_DELTA,
  list: CONTROL_CHECKPOINT,
  frame: TERMINAL_DATA,
  'frame-v2': TERMINAL_DATA,
  'terminal-frame': TERMINAL_DATA,
  'terminal-dirty': TERMINAL_DATA,
  output: TERMINAL_DATA,
  'output-batch': TERMINAL_DATA,
  keyframe: TERMINAL_DATA,
  'memda-history': HISTORY_DATA,
  history: HISTORY_DATA,
  'load-history': HISTORY_DATA,
  ping: HEALTH_CHECKPOINT,
  pong: HEALTH_CHECKPOINT,
  hello: HEALTH_CHECKPOINT,
  asset: ASSETS_DATA,
  assets: ASSETS_DATA,
  file: ASSETS_DATA,
  files: ASSETS_DATA,
  image: ASSETS_DATA,
  images: ASSETS_DATA,
  attachment: ASSETS_DATA,
  attachments: ASSETS_DATA,
});

// The two PREFIX families: every `history-*` type is a history read, every explicit asset/file/image/
// attachment channel is an asset read. A prefix match still lands in a closed (domain, kind) pair.
const HISTORY_PREFIX = 'history-';
const ASSET_PREFIXES = Object.freeze([
  'asset-', 'assets-', 'file-', 'files-', 'image-', 'images-', 'attachment-', 'attachments-',
]);

// The auth keys a peer principal may arrive under. The relay/peer lanes stamp `ws.auth` at the
// handshake; a browser socket has none, which is exactly why browser traffic is not counted here.
const PEER_ID_AUTH_KEYS = Object.freeze(['peerInstanceId', 'peer_instance_id']);

// classifyFrame(type) -> a FROZEN { domain, kind } from the counter's closed vocabularies.
//
// Pure and total: a missing, non-string or unknown type is `control`/`data`, never a new bucket and
// never a throw. The type string is the ONLY input — the frame body is never read.
function classifyFrame(type) {
  if (typeof type !== 'string' || !type) return CONTROL_DATA;
  if (Object.prototype.hasOwnProperty.call(FRAME_CLASSES, type)) return FRAME_CLASSES[type];
  if (type.startsWith(HISTORY_PREFIX)) return HISTORY_DATA;
  for (let index = 0; index < ASSET_PREFIXES.length; index += 1) {
    if (type.startsWith(ASSET_PREFIXES[index])) return ASSETS_DATA;
  }
  return CONTROL_DATA;
}

// The ACTUAL application bytes of an already-encoded frame, or `null` when the value is neither a
// string nor a Buffer. Nothing is serialized, copied or retained to produce this number.
function encodedByteLength(encoded) {
  if (typeof encoded === 'string') return Buffer.byteLength(encoded, 'utf8');
  if (Buffer.isBuffer(encoded)) return encoded.length;
  return null;
}

// noteEncodedFrame(peerId, direction, type, encoded) -> boolean
//
// The peer's id, the closed direction, the frame type and the EXACT encoded bytes. A non-string,
// non-Buffer `encoded` is skipped (`false`) and never JSON.stringify'd, so a diagnostic can never
// invent bytes it did not see. Never throws.
function noteEncodedFrame(peerId, direction, type, encoded) {
  try {
    const jsonBytes = encodedByteLength(encoded);
    if (jsonBytes === null) return false;
    const frameClass = classifyFrame(type);
    return noteProcessTraffic({
      peerId, domain: frameClass.domain, direction, jsonBytes, frames: 1, kind: frameClass.kind,
    });
  } catch {
    return false; // diagnostics, never a transport failure
  }
}

// The TRUSTED peer identity of a hub/peer websocket, or ''.
//
// ONLY `ws.auth.peerInstanceId` / `ws.auth.peer_instance_id` may name the peer: a strict, bounded,
// already-trimmed string. A browser client id (`ws.clientId`) is NEVER substituted — an ordinary hub
// browser has no peer principal, so its traffic is not counted here at all.
function peerIdOfSocket(ws) {
  const auth = ws && typeof ws === 'object' ? ws.auth : null;
  if (!auth || typeof auth !== 'object') return '';
  for (let index = 0; index < PEER_ID_AUTH_KEYS.length; index += 1) {
    const value = auth[PEER_ID_AUTH_KEYS[index]];
    if (typeof value !== 'string') continue;
    const id = value.trim();
    if (!id || id.length > MAX_PEER_ID_LENGTH) continue;
    return id;
  }
  return '';
}

// noteSocketFrame(ws, encoded, channel) -> boolean
//
// Counts ONE frame this process just SUBMITTED to a peer's websocket: the channel is the frame type,
// the bytes are the exact encoded payload the socket already received. A socket with no trusted peer
// principal (a hub browser), a non-string/non-Buffer payload, or a malformed note counts nothing.
// Never throws and never settles a callback differently — the caller's send outcome is unchanged.
function noteSocketFrame(ws, encoded, channel) {
  try {
    const peerId = peerIdOfSocket(ws);
    if (!peerId) return false;
    return noteEncodedFrame(peerId, 'sent', channel, encoded);
  } catch {
    return false;
  }
}

// A fresh COPY of the process-wide counter (the SAME singleton lib/api/machines.js reads).
function snapshot() {
  return getProcessAccounting().snapshot();
}

// resetForTests() -> the SAME counter, emptied in place.
//
// Test seam only. The identity is preserved (references already held stay valid), because isolation
// must never be earned by handing a caller a different counter.
function resetForTests() {
  getProcessAccounting().reset();
  return getProcessAccounting();
}

module.exports = {
  FRAME_CLASSES,
  MAX_PEER_ID_LENGTH,
  classifyFrame,
  encodedByteLength,
  peerIdOfSocket,
  noteEncodedFrame,
  noteSocketFrame,
  snapshot,
  resetForTests,
};
