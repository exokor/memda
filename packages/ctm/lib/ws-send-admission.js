'use strict';

// The hard backpressure close
// below is one of the six attributed-close sites -- routed through lib/ws-close-attribution.js
// so it logs+beacons like every other close site, byte-identical code/reason/ordering otherwise.
const { attributedClose } = require('./ws-close-attribution');
// The peer-wire counter.
// A leaf module (it requires only lib/peer-traffic-accounting), so this
// adds no cycle and no policy: `noteSocketFrame` counts the SUBMITTED application bytes of an
// ACCEPTED send, for a socket whose TRUSTED `ws.auth` principal names a peer — an ordinary hub
// browser (no peer principal) counts nothing. It never throws and never changes the send outcome.
const { noteSocketFrame } = require('./peer-wire-traffic');

const ADMISSION_RESULTS = Object.freeze({
  SENT: 'sent',
  DROPPED_BACKPRESSURE: 'dropped-backpressure',
  CLOSED_BACKPRESSURE: 'closed-backpressure',
  // A BULK-class frame over the bulk high-water is
  // DEFERRED, never dropped-and-forgotten and never closed. It is a *bulk* result only -- the caller
  // (the peer catalog fan-out) may hold the one latest full frame until the socket drains; a caller
  // that does not hold it simply behaves as before (the frame is not written). The 4009 hard close is
  // evaluated for NON-bulk traffic only (a 4 MiB `sessions` catalog on a slow relay was the observed
  // close source; bulk traffic can no longer close the socket at all).
  DEFERRED_BULK: 'deferred-bulk',
  // The mobile-surface broadcast diet — the
  // message was handled (the phone has no handler for this type), not lost.
  DROPPED_DIET: 'dropped-diet',
  // The socket is over its trailing-hour tunnel budget and this stream-class payload was
  // coalesced into the economy lane — the newest payload per (socket, sessionId || channel) is
  // flushed on the next 5 s tick, and immediately when the socket leaves economy.
  COALESCED: 'coalesced',
});

const DEFAULTS = Object.freeze({
  streamHighWaterBytes: 1024 * 1024,
  bulkHighWaterBytes: 256 * 1024,
  hardCeilingBytes: 8 * 1024 * 1024,
  sustainedBehindMs: 120_000,
});

const MEMDA_TERMINAL_CHANNELS = new Set([
  'memda-error',
  'memda-response',
  'memda-user',
  'memda-permission-request',
  'memda-permission-response',
  'memda-permission-ack',
]);
const MEMDA_STREAM_CHANNELS = new Set(['memda-progress', 'memda-transcript-append']);
const SOLICITED_REPLY_CHANNELS = new Set(['memda-history']);

function normalizePayload(payload) {
  if (payload && typeof payload === 'object' && !Buffer.isBuffer(payload)) return payload;
  if (typeof payload !== 'string' || payload[0] !== '{') return null;
  try { return JSON.parse(payload); } catch { return null; }
}

function payloadChannel(payload, explicit = '') {
  if (explicit) return String(explicit);
  return String(normalizePayload(payload)?.type || '');
}

function encodeWsPayload(payload, stringify = JSON.stringify) {
  return typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : stringify(payload);
}

function prepareFrameFanoutEncoding(payload, optimized, stringify = JSON.stringify) {
  return optimized ? encodeWsPayload(payload, stringify) : undefined;
}

function prepareExactJsonEnvelope(payload, stringify = JSON.stringify) {
  if (!payload || typeof payload !== 'object' || Buffer.isBuffer(payload)) {
    throw new TypeError('exact JSON envelope requires an object payload');
  }
  payload.payloadBytes = 0;
  const baseEncoded = stringify(payload);
  const baseBytes = Buffer.byteLength(baseEncoded, 'utf8');
  // Solve `wireBytes = baseBytes - 1 + decimalDigits(wireBytes)` without
  // repeatedly serializing a near-cap frame at decimal digit boundaries.
  let exactBytes = baseBytes;
  for (;;) {
    const next = baseBytes - 1 + String(exactBytes).length;
    if (next === exactBytes) break;
    exactBytes = next;
  }
  payload.payloadBytes = exactBytes;
  const encoded = stringify(payload);
  const measuredBytes = Buffer.byteLength(encoded, 'utf8');
  if (measuredBytes !== exactBytes) {
    throw new RangeError('exact JSON envelope byte accounting mismatch');
  }
  return { encoded, bytes: measuredBytes };
}

// The `memda-transcript-append`
// channel carries BOTH replaceable stream samples and turn LIFECYCLE control notifications —
// server.js's _recordMemdaTranscriptAppend emits recordType=user/assistant rows and bare
// partType=turn_terminal parts, and the client (public/js/memda-session.js
// handleTranscriptAppend) flips generating state or forces a refetch on exactly those.
// Shedding them as replaceable stream samples is what left a live turn reading
// isGenerating=false while its interactive user echo still arrived. Classification therefore
// reads the already-resolved channel plus the payload's decoded recordType/partType, normalized
// exactly like the client's String(value || '').toLowerCase(); every other append stays stream.
// `explicitChannel` is the caller's already-resolved channel (wsSend's `options.channel`).
function classifyWsPayload(payload, explicitClass = '', explicitChannel = '') {
  if (['interactive', 'stream', 'bulk'].includes(explicitClass)) return explicitClass;
  const channel = payloadChannel(payload, explicitChannel);
  if (process.env.CTM_WS_SOLICITED_REPLY_INTERACTIVE !== '0' && SOLICITED_REPLY_CHANNELS.has(channel)) {
    return 'interactive';
  }
  if (process.env.CTM_MEMDA_WS_CLASS_SPLIT !== '0') {
    if (MEMDA_TERMINAL_CHANNELS.has(channel) || channel.startsWith('memda-permission')) return 'interactive';
    if (MEMDA_STREAM_CHANNELS.has(channel)) {
      if (channel === 'memda-transcript-append') {
        const decoded = normalizePayload(payload);
        const recordType = String(decoded?.recordType || '').toLowerCase();
        const partType = String(decoded?.partType || '').toLowerCase();
        if (recordType === 'user' || recordType === 'assistant' || partType === 'turn_terminal') return 'interactive';
      }
      return 'stream';
    }
  }
  if (['frame', 'terminal-tail', 'terminal-dirty', 'session-activity', 'fingerprint'].includes(channel)) return 'stream';
  if (['sessions', 'wake-digest', 'wake-manifest', 'conversation-updated', 'data-changed'].includes(channel)
      || channel.startsWith('memda-')) return 'bulk';
  return 'interactive';
}

function createAdmissionState(options = {}) {
  return {
    streamBehindSince: 0,
    streamBehindSessions: new Map(),
  };
}

function decideWsAdmission(facts = {}) {
  if (!facts.open) return { result: ADMISSION_RESULTS.DROPPED_BACKPRESSURE, reason: 'socket-closed' };
  const now = Number(facts.now) || Date.now();
  const bufferedAmount = Math.max(0, Number(facts.bufferedAmount) || 0);
  const streamBehindSince = Math.max(0, Number(facts.streamBehindSince) || 0);
  const hardCeilingBytes = Math.max(1, Number(facts.hardCeilingBytes) || DEFAULTS.hardCeilingBytes);
  const sustainedBehindMs = Math.max(1, Number(facts.sustainedBehindMs) || DEFAULTS.sustainedBehindMs);
  // The server infers nothing
  // about a client -- there is no hidden/visible admission state left. streamBehindSince is
  // armed by a stream drop and cleared by a later successful drained stream send (see wsSend), so
  // a genuinely current backlog is caught unconditionally here; the raw bufferedAmount check below
  // is the other, independent hard-ceiling trigger.
  // BOTH hard-close triggers are for NON-bulk traffic. A bulk frame (the full `sessions`
  // peer catalog, a wake digest, ...) must never close the socket: it is deferred instead (below), so
  // a slow relay can no longer turn a 4 MiB catalog into a 4009. `trafficClass` therefore has to be
  // resolved BEFORE this check, not after it.
  const trafficClass = classifyWsPayload(facts.payload, facts.trafficClass);
  if (trafficClass !== 'bulk'
      && (bufferedAmount > hardCeilingBytes
        || (streamBehindSince && now - streamBehindSince > sustainedBehindMs))) {
    return { result: ADMISSION_RESULTS.CLOSED_BACKPRESSURE, reason: 'hard-ceiling' };
  }
  if (trafficClass === 'stream' && bufferedAmount > (Number(facts.streamHighWaterBytes) || DEFAULTS.streamHighWaterBytes)) {
    return { result: ADMISSION_RESULTS.DROPPED_BACKPRESSURE, reason: 'stream-high-water' };
  }
  if (trafficClass === 'bulk' && bufferedAmount > (Number(facts.bulkHighWaterBytes) || DEFAULTS.bulkHighWaterBytes)) {
    return { result: ADMISSION_RESULTS.DEFERRED_BULK, reason: 'bulk-high-water' };
  }
  return { result: ADMISSION_RESULTS.SENT, reason: 'admitted' };
}

function wsSend(ws, payload, options = {}) {
  if (!ws) return ADMISSION_RESULTS.DROPPED_BACKPRESSURE;
  const state = ws._ctmAdmission || createAdmissionState(options);
  ws._ctmAdmission = state;
  const now = Number(options.now) || Date.now();
  const trafficClass = classifyWsPayload(payload, options.class, options.channel);
  const channel = payloadChannel(payload, options.channel);
  const decision = options.admissionEnabled === false
    ? { result: ws.readyState === 1 ? ADMISSION_RESULTS.SENT : ADMISSION_RESULTS.DROPPED_BACKPRESSURE, reason: 'disabled' }
    : decideWsAdmission({
      open: ws.readyState === 1,
      bufferedAmount: ws.bufferedAmount,
      streamBehindSince: state.streamBehindSince,
      trafficClass,
      payload,
      now,
      streamHighWaterBytes: options.streamHighWaterBytes,
      bulkHighWaterBytes: options.bulkHighWaterBytes,
      hardCeilingBytes: options.hardCeilingBytes,
      sustainedBehindMs: options.sustainedBehindMs,
    });
  if (decision.result === ADMISSION_RESULTS.CLOSED_BACKPRESSURE) {
    try {
      attributedClose(ws, {
        code: 4009,
        reason: 'backpressure',
        initiator: 'backpressure',
        sessionId: options.sessionId,
        clientId: ws?.clientId,
        log: options.closeLogFn,
        beacon: options.closeBeaconFn,
      });
    } catch {}
    options.onClosedBackpressure?.({ ws, payload, channel, sessionId: options.sessionId });
    return decision.result;
  }
  if (decision.result === ADMISSION_RESULTS.DROPPED_BACKPRESSURE) {
    if (trafficClass === 'stream') {
      if (!state.streamBehindSince) state.streamBehindSince = now;
      if (options.sessionId) state.streamBehindSessions.set(String(options.sessionId), Number(options.lastSeq) || 0);
    }
    options.onDroppedBackpressure?.({ ws, payload, channel, sessionId: options.sessionId });
    return decision.result;
  }
  // The frame was NOT written, but nothing is lost or closed -- the caller is told it
  // was deferred so it can hold (at most) one pending full frame per socket and flush it on drain.
  // Deliberately does NOT arm the stream-behind window: that window is a STREAM concept, and bulk
  // traffic must not be able to arm a close path at all.
  if (decision.result === ADMISSION_RESULTS.DEFERRED_BULK) {
    options.onDeferredBulk?.({ ws, payload, channel, sessionId: options.sessionId });
    return decision.result;
  }
  if (trafficClass === 'stream' && Number(ws.bufferedAmount || 0) <= (Number(options.streamHighWaterBytes) || DEFAULTS.streamHighWaterBytes)) {
    state.streamBehindSince = 0;
  }
  const encoded = options.preEncoded !== undefined
    ? options.preEncoded
    : encodeWsPayload(payload, options.stringify);
  try {
    if (typeof options.callback === 'function' && ws.send.length >= 2) {
      ws.send(encoded, options.callback);
      noteSocketFrame(ws, encoded, channel);
    } else {
      ws.send(encoded);
      options.callback?.();
      noteSocketFrame(ws, encoded, channel);
    }
  } catch (error) {
    if (typeof options.callback === 'function') options.callback(error);
    return ADMISSION_RESULTS.DROPPED_BACKPRESSURE;
  }
  return ADMISSION_RESULTS.SENT;
}

// The frame channel
// skips the ADMISSION DECISION (no stream-high-water/hard-ceiling/close-4009), not the single
// send primitive -- this is the one raw `ws.send` outside `wsSend` above, so frame fan-out has
// somewhere off-protocol-send-lint-legal to call instead of `client.send(` directly.
function sendFrame(ws, encoded) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    ws.send(encoded);
    // The frame fan-out's own channel name is the type: a `frame` is terminal data, and only a
    // TRUSTED peer principal counts (see peer-wire-traffic). Counted after the send was accepted.
    noteSocketFrame(ws, encoded, 'frame');
    return true;
  } catch (error) {
    // REPORT: the caller only sees `false` (its `send-error` outcome); the cause is
    // logged once per socket so a throwing socket is visible without flooding at frame rate.
    if (!ws._ctmSendFrameErrorReported) {
      ws._ctmSendFrameErrorReported = true;
      console.warn(`[ws-send] sendFrame threw client=${String(ws.clientId || '').slice(0, 12)} `
        + `gen=${Number(ws.socketGeneration || 0)}: ${error && error.message ? error.message : String(error)}`);
    }
    return false;
  }
}

module.exports = {
  ADMISSION_RESULTS,
  DEFAULTS,
  SOLICITED_REPLY_CHANNELS,
  classifyWsPayload,
  createAdmissionState,
  decideWsAdmission,
  encodeWsPayload,
  normalizePayload,
  payloadChannel,
  prepareExactJsonEnvelope,
  prepareFrameFanoutEncoding,
  sendFrame,
  wsSend,
};
