'use strict';

// The reader enforces a memory-guard cap on raw frame bytes. Large payloads
// must be split into separate chunk frames, not multiple data lines in one frame.
const SSE_INLINE_MAX_BYTES = Number(process.env.MEMDA_SSE_INLINE_MAX_BYTES) || 262144;
const CHUNKING_ENABLED = process.env.MEMDA_SSE_CHUNKING !== '0';
const SSE_MAX_QUEUED_BYTES = Number(process.env.MEMDA_SSE_MAX_QUEUED_BYTES) || 16 * 1024 * 1024;
const SSE_MAX_QUEUED_FRAMES = Number(process.env.MEMDA_SSE_MAX_QUEUED_FRAMES) || 1024;
let _sseChunkIdCounter = 0;
function nextSseChunkId() {
  _sseChunkIdCounter = (_sseChunkIdCounter + 1) % Number.MAX_SAFE_INTEGER;
  return _sseChunkIdCounter;
}

function reportSseError(source, error, options = {}) {
  if (options.reportFailures === false) return;
  try { require('../telemetry').trackError(source, error); } catch (_e) { /* expected: telemetry itself must never throw into the write path */ }
}

function notifyFrameWrite(options, result) {
  try { options?.onFrameWrite?.(result); } catch (err) {
    reportSseError('chat-api-sse-write-observer', err, options);
  }
}

function writeFrame(res, frame, options = {}) {
  if (!res
    || res.writableEnded
    || res.destroyed
    || res.writable === false
    || typeof res.write !== 'function') {
    const error = new Error('SSE response is closed or unwritable');
    reportSseError('chat-api-sse-write', error, options);
    notifyFrameWrite(options, { ok: false, threw: false, closed: true, backpressure: false, error });
    return { ok: false, backpressure: false, error };
  }
  try {
    const backpressure = res.write(frame) === false;
    notifyFrameWrite(options, { ok: true, threw: false, closed: false, backpressure });
    return { ok: true, backpressure };
  } catch (err) {
    reportSseError('chat-api-sse-write', err, options);
    notifyFrameWrite(options, { ok: false, threw: true, closed: false, backpressure: false, error: err });
    return { ok: false, backpressure: false, error: err };
  }
}

function formatSseFrame(payloadString, eventName = '') {
  const prefix = eventName ? `event: ${eventName}\n` : '';
  return prefix + 'data: ' + payloadString + '\n\n';
}

function writeSseFrame(res, payloadString, options = {}, eventName = '') {
  return writeFrame(res, formatSseFrame(payloadString, eventName), options).ok;
}

function positiveCap(value, fallback) {
  if (value == null) return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

function createSseSender(res, options = {}) {
  const chunkingEnabled = options.chunking !== false && CHUNKING_ENABLED;
  const maxQueuedBytes = positiveCap(options.maxQueuedBytes, SSE_MAX_QUEUED_BYTES);
  const maxQueuedFrames = positiveCap(options.maxQueuedFrames, SSE_MAX_QUEUED_FRAMES);
  const queue = [];
  const flushWaiters = new Set();
  let queuedBytes = 0;
  let paused = false;
  let accepting = true;
  let terminalError = null;

  const pending = () => paused || queue.length > 0;
  const pendingInfo = () => ({ frames: queue.length, bytes: queuedBytes });
  const removeListeners = () => {
    if (typeof res?.removeListener !== 'function') return;
    res.removeListener('drain', onDrain);
    res.removeListener('close', onClose);
    res.removeListener('error', onError);
    res.removeListener('finish', onFinish);
  };
  const settleFlush = () => {
    if (pending() || terminalError) return;
    for (const waiter of flushWaiters) waiter.resolve();
    flushWaiters.clear();
  };
  const terminate = (error) => {
    if (terminalError) return;
    terminalError = error instanceof Error ? error : new Error(String(error || 'SSE response closed'));
    accepting = false;
    paused = false;
    queue.length = 0;
    queuedBytes = 0;
    removeListeners();
    for (const waiter of flushWaiters) waiter.reject(terminalError);
    flushWaiters.clear();
    try { options.onTerminalError?.(terminalError); } catch (err) {
      reportSseError('chat-api-sse-terminal-observer', err, options);
    }
  };
  const reportOverflow = (frames, bytes) => {
    const error = new Error('SSE sender queue capacity exceeded');
    error.code = 'MEMDA_SSE_QUEUE_OVERFLOW';
    const details = {
      queuedFrames: queue.length,
      queuedBytes,
      attemptedFrames: frames,
      attemptedBytes: bytes,
      maxQueuedFrames,
      maxQueuedBytes,
    };
    reportSseError('chat-api-sse-queue-overflow', error, options);
    try { options.onOverflow?.(error, details); } catch (err) {
      reportSseError('chat-api-sse-overflow-observer', err, options);
    }
    return false;
  };
  const enqueue = (frames) => {
    const bytes = frames.reduce((sum, frame) => sum + Buffer.byteLength(frame), 0);
    if (queue.length + frames.length > maxQueuedFrames || queuedBytes + bytes > maxQueuedBytes) {
      return reportOverflow(frames.length, bytes);
    }
    for (const frame of frames) queue.push({ frame, bytes: Buffer.byteLength(frame) });
    queuedBytes += bytes;
    return true;
  };
  const sendFrames = (frames) => {
    if (!accepting || terminalError) return false;
    if (paused) return enqueue(frames);
    for (let index = 0; index < frames.length; index++) {
      const result = writeFrame(res, frames[index], options);
      if (!result.ok) {
        terminate(result.error || new Error('SSE frame write failed'));
        return false;
      }
      if (result.backpressure) {
        paused = true;
        if (index + 1 < frames.length && !enqueue(frames.slice(index + 1))) {
          terminate(Object.assign(new Error('SSE event exceeded queue capacity after backpressure'), {
            code: 'MEMDA_SSE_QUEUE_OVERFLOW',
          }));
          return false;
        }
        return true;
      }
    }
    settleFlush();
    return true;
  };
  function onDrain() {
    if (terminalError) return;
    paused = false;
    while (queue.length > 0) {
      const next = queue.shift();
      queuedBytes -= next.bytes;
      const result = writeFrame(res, next.frame, options);
      if (!result.ok) {
        terminate(result.error || new Error('SSE frame write failed'));
        return;
      }
      if (result.backpressure) {
        paused = true;
        return;
      }
    }
    settleFlush();
  }
  function onClose() { terminate(new Error('SSE response closed')); }
  function onError(error) { terminate(error || new Error('SSE response errored')); }
  function onFinish() { terminate(new Error('SSE response finished')); }

  if (typeof res?.on === 'function') {
    res.on('drain', onDrain);
    res.on('close', onClose);
    res.on('error', onError);
    res.on('finish', onFinish);
  }

  function sendEvent(event, frameOptions = {}) {
    const eventName = frameOptions.event || '';
    if (eventName && !/^[A-Za-z0-9_.-]+$/.test(eventName)) {
      reportSseError('chat-api-sse-event-name', new Error('Invalid SSE event name'), options);
      return false;
    }
    let payload;
    try {
      payload = JSON.stringify(event);
      if (typeof payload !== 'string') throw new TypeError('SSE event must serialize to a JSON string');
    } catch (err) {
      reportSseError('chat-api-sse-serialize', err, options);
      return false;
    }
    const byteLength = Buffer.byteLength(payload);
    if (!chunkingEnabled || byteLength <= SSE_INLINE_MAX_BYTES) {
      return sendFrames([formatSseFrame(payload, eventName)]);
    }
    const id = nextSseChunkId();
    const buf = Buffer.from(payload, 'utf8');
    // Compute UTF-8-safe boundaries: never cut inside a multi-byte codepoint,
    // or reassembly (decode-then-concatenate on the reader) would corrupt data.
    const boundaries = [0];
    let cursor = 0;
    while (cursor < buf.length) {
      let next = Math.min(cursor + SSE_INLINE_MAX_BYTES, buf.length);
      // Continuation bytes are 10xxxxxx (0x80-0xBF); back off until we land
      // on a codepoint start (or byte 0/end, which are always safe).
      while (next < buf.length && (buf[next] & 0xC0) === 0x80) next--;
      boundaries.push(next);
      cursor = next;
    }
    const total = boundaries.length - 1;
    const frames = [];
    for (let seq = 0; seq < total; seq++) {
      const slice = buf.subarray(boundaries[seq], boundaries[seq + 1]).toString('utf8');
      const chunkPayload = JSON.stringify({ type: 'chunk', id, seq, total, payload: slice });
      frames.push(formatSseFrame(chunkPayload, eventName));
    }
    return sendFrames(frames);
  }

  sendEvent.pending = pending;
  sendEvent.pendingInfo = pendingInfo;
  sendEvent.flush = () => {
    if (terminalError) return Promise.reject(terminalError);
    if (!pending()) return Promise.resolve();
    return new Promise((resolve, reject) => flushWaiters.add({ resolve, reject }));
  };
  sendEvent.close = () => {
    accepting = false;
    return sendEvent.flush();
  };
  sendEvent.end = async () => {
    try {
      await sendEvent.close();
    } catch (_error) {
      return false;
    }
    if (!res.writableEnded && !res.destroyed && typeof res.end === 'function') res.end();
    return true;
  };
  sendEvent.writeRawFrame = (frame) => sendFrames([String(frame)]);
  return sendEvent;
}

module.exports = {
  createSseSender,
  writeSseFrame,
  SSE_INLINE_MAX_BYTES,
  CHUNKING_ENABLED,
  SSE_MAX_QUEUED_BYTES,
  SSE_MAX_QUEUED_FRAMES,
};
