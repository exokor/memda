'use strict';

// Shared wire framing for the session-host
// control socket. Both workers/session-host-pool-process.js and
// workers/session-host-process.js use this to serve the SAME message
// protocol the fork IPC channel already carries, over a unix-domain socket
// they own -- so a later WP can reconnect after the primary restarts. Pure
// encode/decode, no transport/process concerns here.
//
// Frame shape: 4-byte little-endian length prefix + JSON body (UTF-8).

const MAX_FRAME_BYTES = 8 * 1024 * 1024;

// FLOOR CONTRACT (restart/resume, frozen forever). Any CTM, however new, can dial any host
// that speaks the floor: the four frames in FLOOR_FRAMES keep their required fields and meaning
// for as long as FLOOR_VERSION is 0. Changes are additive OPTIONAL fields only; removing or
// repurposing a required field means bumping FLOOR_VERSION, which makes older hosts
// incompatible (killed and revived once). Beyond the floor, PROTOCOL_VERSION and the host's
// closure hash only mark a host 'upgrade-pending' -- adopted now, upgraded later, never killed.
// A hello always carries protocolVersion/floorVersion; every host's `state` reply echoes them
// plus closureHash/closureFiles (sha256 of the files the host loaded). A dialer judges the
// reply with lib/host-runtime-compatibility.js: floor mismatch or no closureHash = incompatible.
// v2 is a migration boundary: v1 hosts did not prove embedded-mirror capability.
// v3 adds process-start code identity.
const PROTOCOL_VERSION = 3;
// Bumped only when a host older than this can never be safely adopted (frame semantics break).
const FLOOR_VERSION = 0;

// The floor frames and the fields each must carry (frozen with FLOOR_VERSION above).
const FLOOR_FRAMES = Object.freeze({
  hello: Object.freeze(['type', 'serverBootId', 'connectionRole', 'lastSeq', 'protocolVersion', 'floorVersion']),
  state: Object.freeze(['type', 'protocolVersion', 'floorVersion', 'closureHash', 'closureFiles', 'sessions']),
  handoff: Object.freeze(['type', 'handoffId', 'successorSocketPath', 'manifestPath', 'deadlineMs']),
  'shutdown-session': Object.freeze(['type', 'sessionId', 'intent']),
});

// Throws naming the first missing required field (or an unknown frame type).
function assertFloorFrame(frame) {
  const required = FLOOR_FRAMES[frame && frame.type];
  if (!required) throw new Error(`not a floor frame: ${String(frame && frame.type)}`);
  for (const field of required) {
    if (frame[field] === undefined) throw new Error(`floor frame '${frame.type}' is missing required field '${field}'`);
  }
  return frame;
}

// Handoff: the old host exits with this code after `handoff-release` (an expected exit, not a crash).
const HOST_HANDOFF_EXIT_CODE = 90;
const HANDOFF_DEADLINE_MS = 10_000;

const CONTROL_CONNECTION_ROLE = Object.freeze({
  CONTROLLER: 'controller',
  PROBE: 'probe',
});

// A liveness probe needs exactly one state reply; it must never replace the
// persistent manager/adopter connection that receives all later host replies.
// `serverBootId === 'probe'` preserves the role of probes from the pre-role wire
// shape while upgraded callers send the explicit field.
function controlConnectionRole(message) {
  if (message?.connectionRole === CONTROL_CONNECTION_ROLE.PROBE
      || String(message?.serverBootId || '') === CONTROL_CONNECTION_ROLE.PROBE) {
    return CONTROL_CONNECTION_ROLE.PROBE;
  }
  return CONTROL_CONNECTION_ROLE.CONTROLLER;
}

function encodeFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

// Incremental frame decoder. `onFrame(obj)` fires once per complete, parsed
// frame. `onError(err)` fires at most once and means the byte stream is no
// longer trustworthy (oversized length prefix or unparseable JSON body) --
// the caller owns the connection and is expected to destroy it; this decoder
// never touches the socket itself and never throws.
function createFrameDecoder({ onFrame, onError, maxFrameBytes = MAX_FRAME_BYTES } = {}) {
  let buf = Buffer.alloc(0);
  let errored = false;
  return {
    push(chunk) {
      if (errored) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
      for (;;) {
        if (buf.length < 4) return;
        const len = buf.readUInt32LE(0);
        if (!Number.isFinite(len) || len < 0 || len > maxFrameBytes) {
          errored = true;
          try { onError(new Error(`control frame exceeds max size (${len} > ${maxFrameBytes})`)); }
          catch { /* expected: decoder must never throw into the socket's data handler */ }
          return;
        }
        if (buf.length < 4 + len) return; // wait for more bytes
        const body = buf.subarray(4, 4 + len);
        buf = buf.subarray(4 + len);
        let msg;
        try {
          msg = JSON.parse(body.toString('utf8'));
        } catch (err) {
          errored = true;
          try { onError(err); }
          catch { /* expected: decoder must never throw into the socket's data handler */ }
          return;
        }
        try { onFrame(msg); }
        catch (err) {
          errored = true;
          try { onError(err); }
          catch { /* expected: decoder must never throw into the socket's data handler */ }
          return;
        }
      }
    },
  };
}

module.exports = {
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  FLOOR_VERSION,
  FLOOR_FRAMES,
  HOST_HANDOFF_EXIT_CODE,
  HANDOFF_DEADLINE_MS,
  assertFloorFrame,
  CONTROL_CONNECTION_ROLE,
  controlConnectionRole,
  encodeFrame,
  createFrameDecoder,
};
