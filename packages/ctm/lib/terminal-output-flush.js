'use strict';

const RECENT_INPUT_ECHO_WINDOW_MS = 100;
const CODEX_BULK_INPUT_REDRAW_COALESCE_MS = 350;
const CODEX_BULK_INPUT_MIN_BYTES = Math.max(
  1,
  Number(process.env.CODEX_BULK_INPUT_MIN_BYTES || process.env.CTM_CODEX_BULK_INPUT_MIN_BYTES) || 64,
);

function isCodexBulkInput(data, minBytes = CODEX_BULK_INPUT_MIN_BYTES) {
  return Buffer.byteLength(String(data || ''), 'utf8') >= Math.max(1, Number(minBytes) || 64);
}

function computeFlushRedrawVerdict(batch, options = {}) {
  const raw = String(batch || '');
  const maxTailChars = Math.max(1, Number(options.maxTailChars) || 32 * 1024);
  const classified = typeof options.classifiedText === 'string'
    ? options.classifiedText
    : (raw.length > maxTailChars ? raw.slice(-maxTailChars) : raw);
  const predicates = options.predicates || {};
  const call = (name) => typeof predicates[name] === 'function'
    ? predicates[name](classified, raw)
    : false;
  const agentType = String(options.agentType || '');
  const recentInput = Number(options.lastInputTs) > 0
    && Number(options.now ?? Date.now()) - Number(options.lastInputTs) <= 1500;
  const isCompleteSyncFrame = call('completeSyncFrame');
  const isCodexComposerInputRedraw = call('codexComposerInputRedraw');
  const isCodexSynchronizedTuiRedraw = call('codexSynchronizedTuiRedraw');
  const isRecentCodexNativeSkillRedraw = call('recentCodexNativeSkillRedraw');
  const isCodexNativeRedrawContinuation = call('codexNativeRedrawContinuation');
  const isClaudeTuiRedraw = call('claudeTuiRedraw');
  const isCodexRedraw = agentType === 'codex' && (
    isCodexComposerInputRedraw || isCodexSynchronizedTuiRedraw
    || isRecentCodexNativeSkillRedraw || isCodexNativeRedrawContinuation
  );
  return Object.freeze({
    agentType,
    recentInput,
    isCompleteSyncFrame,
    isCodexComposerInputRedraw,
    isCodexSynchronizedTuiRedraw,
    isRecentCodexNativeSkillRedraw,
    isCodexNativeRedrawContinuation,
    isClaudeTuiRedraw,
    isCodexRedraw,
    fastRelease: recentInput && isCompleteSyncFrame && agentType === 'codex',
    classifiedChars: classified.length,
  });
}
const CODEX_SEMANTIC_REDRAW_FAST_MAX_BYTES = 2048;
const CLASSIFY_TAIL_BYTES = 64 * 1024;
const OUTPUT_FLUSH_MAX_BYTES = 256 * 1024;
const OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES = 128 * 1024;
// A single Codex composer keystroke echo is a small synchronized-output TUI
// redraw (cursor moves + one row repaint). It is far below a full-screen
// repaint. Flushing it at ~1ms (instead of the 8ms generic recent-input path)
// makes typing feel snappy without touching bulk-output coalescing.
const CODEX_COMPOSER_INPUT_REDRAW_FAST_MAX_BYTES = 512;
const OUTPUT_BULK_FAST_PATH_BYTES = 64 * 1024;
const COMPLETED_FRAME_STORM_WINDOW_MS = 100;
const COMPLETED_FRAME_STORM_MIN_FRAMES = 3;

function headlessFeedFlushDelay(value, options = {}) {
  if (options.recentInput === true) return 1;
  return 8;
}

function flushByteCapEnabled(env = process.env) {
  return env.CTM_FLUSH_BYTE_CAP !== '0';
}

function splitUtf8ByBytes(value, maxBytes) {
  const limit = Math.max(4, Math.floor(Number(maxBytes) || 0));
  const encoded = Buffer.from(String(value || ''), 'utf8');
  if (encoded.length <= limit) return [encoded.toString('utf8')];
  const chunks = [];
  let offset = 0;
  while (offset < encoded.length) {
    let end = Math.min(encoded.length, offset + limit);
    if (end < encoded.length) {
      while (end > offset && (encoded[end] & 0xc0) === 0x80) end -= 1;
    }
    if (end === offset) end = Math.min(encoded.length, offset + limit);
    chunks.push(encoded.subarray(offset, end).toString('utf8'));
    offset = end;
  }
  return chunks;
}

function planCappedOutputAppend(current, data, maxBytes, currentBytes) {
  const limit = Math.max(4, Math.floor(Number(maxBytes) || 0));
  const pending = String(current || '');
  const incoming = String(data || '');
  const pendingBytes = Number.isFinite(Number(currentBytes)) && Number(currentBytes) >= 0
    ? Math.floor(Number(currentBytes))
    : Buffer.byteLength(pending, 'utf8');
  const incomingBytes = Buffer.byteLength(incoming, 'utf8');

  if (pendingBytes + incomingBytes < limit) {
    return { flushes: [], pending: pending + incoming, pendingBytes: pendingBytes + incomingBytes };
  }

  const chunks = splitUtf8ByBytes(pending + incoming, limit);
  const last = chunks[chunks.length - 1] || '';
  const lastBytes = Buffer.byteLength(last, 'utf8');
  if (lastBytes === limit) {
    return { flushes: chunks, pending: '', pendingBytes: 0 };
  }
  return {
    flushes: chunks.slice(0, -1),
    pending: last,
    pendingBytes: lastBytes,
  };
}

function createBoundedFlushScheduler(options = {}) {
  const flush = options.flush;
  const schedule = options.schedule || setImmediate;
  const onIdle = options.onIdle || (() => {});
  const maxPerTurn = Math.max(1, Math.floor(Number(options.maxPerTurn) || 2));
  if (typeof flush !== 'function') throw new TypeError('flush is required');
  const queue = [];
  let scheduled = false;
  let draining = false;

  const requestDrain = () => {
    if (scheduled || draining || !queue.length) return;
    scheduled = true;
    schedule(drain);
  };
  const drain = () => {
    scheduled = false;
    if (draining) return;
    draining = true;
    try {
      let count = 0;
      while (queue.length && count < maxPerTurn) {
        flush(queue.shift());
        count += 1;
      }
    } finally {
      draining = false;
    }
    if (queue.length) requestDrain();
    else onIdle();
  };

  return {
    enqueue(batches) {
      for (const batch of Array.isArray(batches) ? batches : [batches]) {
        if (batch) queue.push(batch);
      }
      requestDrain();
      return queue.length;
    },
    get pending() {
      return queue.length;
    },
  };
}

function bulkOutputFastPathDecision(options = {}) {
  const batchBytes = Math.max(0, Number(options.batchBytes) || 0);
  const control = options.controlMarkers || {};
  const agentType = String(options.agentType || '').toLowerCase();
  const codexRedraw = agentType === 'codex' && options.codexRedraw === true;
  if (batchBytes < OUTPUT_BULK_FAST_PATH_BYTES) return { fast: false, codexRedraw: false };
  const hasInteractiveControl = !!(
    control.syncAny || control.syncOn || control.syncOff || control.codexCursor || control.claudeCursor
  );
  if (!hasInteractiveControl) return { fast: true, codexRedraw: false };
  const completeCodexRedraw = codexRedraw && control.syncOn && control.syncOff;
  return { fast: !!completeCodexRedraw, codexRedraw: !!completeCodexRedraw };
}

function isCompletedCodexFullRepaint(batch, agentType) {
  const raw = String(batch || '');
  return String(agentType || '').toLowerCase() === 'codex' &&
    raw.includes('\x1b[?2026h') &&
    raw.includes('\x1b[?2026l') &&
    raw.includes('\x1b[2J');
}

function createCompletedSyncFrameCoalescer(options = {}) {
  const now = options.now || Date.now;
  const windowMs = Math.max(1, Number(options.windowMs) || COMPLETED_FRAME_STORM_WINDOW_MS);
  const minFrames = Math.max(2, Number(options.minFrames) || COMPLETED_FRAME_STORM_MIN_FRAMES);
  const arrivals = [];
  let pending = '';

  return {
    offer(batch, agentType) {
      const raw = String(batch || '');
      if (!isCompletedCodexFullRepaint(raw, agentType)) return { action: 'pass', batch: raw };
      const at = now();
      while (arrivals.length && at - arrivals[0] > windowMs) arrivals.shift();
      arrivals.push(at);
      if (pending || arrivals.length >= minFrames) {
        pending = raw;
        return { action: 'hold', batch: '' };
      }
      return { action: 'pass', batch: raw };
    },
    takePending() {
      const batch = pending;
      pending = '';
      return batch;
    },
    get hasPending() {
      return !!pending;
    },
  };
}

function createFlushCoalesceMemo(coalesce) {
  const cache = new Map();
  return function coalesceOnce(value) {
    const input = String(value == null ? '' : value);
    if (cache.has(input)) return cache.get(input);
    const result = coalesce(input);
    cache.set(input, result);
    return result;
  };
}

function summarizeTerminalControlMarkers(value) {
  const raw = String(value || '');
  const summary = {
    syncAny: false,
    syncOn: false,
    syncOff: false,
    codexCursor: false,
    claudeCursor: false,
    erase2J: false,
    erase3J: false,
    cursorHome: false,
  };
  let offset = 0;
  while (offset < raw.length) {
    const esc = raw.indexOf('\x1b[', offset);
    if (esc < 0) break;
    if (raw.startsWith('\x1b[?2026', esc)) {
      summary.syncAny = true;
      if (raw.startsWith('\x1b[?2026h', esc)) summary.syncOn = true;
      if (raw.startsWith('\x1b[?2026l', esc)) summary.syncOff = true;
    }
    let cursor = esc + 2;
    while (cursor < raw.length && /[0-9;?]/.test(raw[cursor])) cursor += 1;
    const final = raw[cursor] || '';
    if (final && 'HJfK'.includes(final)) summary.codexCursor = true;
    if (final && 'ACHJKf'.includes(final)) summary.claudeCursor = true;
    if (final === 'H') summary.cursorHome = true;
    const params = raw.slice(esc + 2, cursor);
    if (final === 'J' && params === '2') summary.erase2J = true;
    if (final === 'J' && params === '3') summary.erase3J = true;
    // Resume at the candidate final byte. If a torn CSI runs into the ESC that
    // starts the next sequence, consuming that byte would hide a real marker.
    offset = Math.max(esc + 2, cursor);
  }
  return summary;
}

function _mergeTerminalControlMarkerSummary(target, source) {
  for (const key of Object.keys(target)) target[key] ||= source[key] === true;
  return target;
}

function _incompleteCsiSuffix(value) {
  const raw = String(value || '');
  const esc = raw.lastIndexOf('\x1b[');
  if (esc < 0) return raw.endsWith('\x1b') ? '\x1b' : '';
  const suffix = raw.slice(esc);
  for (let index = 2; index < suffix.length; index += 1) {
    const code = suffix.charCodeAt(index);
    if (code >= 0x40 && code <= 0x7e) return '';
  }
  return suffix.slice(-64);
}

function summarizeTerminalControlMarkersIncremental(value, options = {}) {
  const maxBytes = Math.max(4, Math.floor(Number(options.maxBytes) || CLASSIFY_TAIL_BYTES));
  const summary = summarizeTerminalControlMarkers('');
  let carry = '';
  for (const segment of splitUtf8ByBytes(value, maxBytes)) {
    if (typeof options.onSegment === 'function') options.onSegment(segment);
    const input = carry + segment;
    _mergeTerminalControlMarkerSummary(summary, summarizeTerminalControlMarkers(input));
    carry = _incompleteCsiSuffix(input);
  }
  return summary;
}

function terminalOutputBatchSize(value, classifyTailBound, byteLength = Buffer.byteLength) {
  const text = String(value || '');
  return classifyTailBound ? byteLength(text, 'utf8') : text.length;
}

function hasTerminalControl(data) {
  return /[\x00-\x1f\x7f\x1b]/.test(String(data || ''));
}

function isCodexSession(session) {
  const value = String(
    (session && (session.agentType || session._providerId || session.type || session.cmd)) || ''
  ).toLowerCase();
  return /\bcodex\b|\/codex(?:\s|$)|\\codex(?:\s|$)/.test(value);
}

function isCodexSemanticComposerRedraw(data) {
  const text = String(data || '');
  if (!text || text.length > CODEX_SEMANTIC_REDRAW_FAST_MAX_BYTES) return false;
  if (!text.includes('\x1b[?2026h') || !text.includes('\x1b[?2026l')) return false;
  return /\[(?:Image #[0-9]+(?::[^\]]*)?|Attached images?:[^\]]+)\]/.test(text) ||
    /\x1b\[[0-9;]*m[$/][A-Za-z0-9][A-Za-z0-9_.:-]*/.test(text);
}

// A small Codex composer keystroke echo: a synchronized-output (DEC 2026)
// wrapped redraw under the composer-size bound. This is broader than
// isCodexSemanticComposerRedraw (which only matches image tokens / styled
// command triggers) — it covers ordinary character typing into the native
// composer so each keystroke echo can flush promptly instead of waiting 8ms.
function isCodexComposerInputRedraw(data) {
  const text = String(data || '');
  if (!text || text.length > CODEX_COMPOSER_INPUT_REDRAW_FAST_MAX_BYTES) return false;
  return text.includes('\x1b[?2026h') && text.includes('\x1b[?2026l');
}

function isRecentInput(session, now) {
  const ts = Number(session && (session._lastInputTs || session.lastUserInputAt) || 0);
  return !!ts && (now - ts) >= 0 && (now - ts) < RECENT_INPUT_ECHO_WINDOW_MS;
}

function shouldReleaseCompletedInteractiveSyncFrame(agentType, isRedraw) {
  return isRedraw === true && String(agentType || '').toLowerCase() === 'codex';
}

function terminalOutputFlushDelay(data, session, now = Date.now()) {
  const text = String(data || '');
  const len = text.length;
  if (len < 4) return 1;

  const recentInput = isRecentInput(session, now);
  const hasControl = hasTerminalControl(text);
  const bulkInputUntil = Number(session && session._codexComposerBulkInputUntil || 0);
  if (hasControl && bulkInputUntil > now) {
    return Math.max(32, Math.min(CODEX_BULK_INPUT_REDRAW_COALESCE_MS, bulkInputUntil - now));
  }

  // Plain local shell echoes should stay near-instant. ANSI/TUI redraw frames
  // need a short coalescing window; otherwise each key can fan out into many
  // websocket/browser writes and make real typing feel worse.
  if (recentInput && !hasControl && len <= 10) return 1;
  if (recentInput && hasControl && isCodexSession(session) && isCodexSemanticComposerRedraw(text)) return 1;
  // Ordinary Codex composer keystroke echo: small synchronized-output redraw on
  // recent input. Flush near-instant so native typing feels snappy. Bounded by
  // CODEX_COMPOSER_INPUT_REDRAW_FAST_MAX_BYTES so bulk frames never qualify.
  if (recentInput && hasControl && isCodexSession(session) && isCodexComposerInputRedraw(text)) return 1;
  if (recentInput && len < 512) return 8;

  return len < 256 ? 8 : 32;
}

module.exports = {
  CODEX_BULK_INPUT_MIN_BYTES,
  RECENT_INPUT_ECHO_WINDOW_MS,
  CODEX_BULK_INPUT_REDRAW_COALESCE_MS,
  CODEX_SEMANTIC_REDRAW_FAST_MAX_BYTES,
  CODEX_COMPOSER_INPUT_REDRAW_FAST_MAX_BYTES,
  CLASSIFY_TAIL_BYTES,
  OUTPUT_FLUSH_MAX_BYTES,
  OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES,
  OUTPUT_BULK_FAST_PATH_BYTES,
  bulkOutputFastPathDecision,
  computeFlushRedrawVerdict,
  createBoundedFlushScheduler,
  createCompletedSyncFrameCoalescer,
  createFlushCoalesceMemo,
  flushByteCapEnabled,
  headlessFeedFlushDelay,
  hasTerminalControl,
  isCodexSession,
  isCodexSemanticComposerRedraw,
  isCodexComposerInputRedraw,
  isCodexBulkInput,
  isRecentInput,
  planCappedOutputAppend,
  shouldReleaseCompletedInteractiveSyncFrame,
  splitUtf8ByBytes,
  summarizeTerminalControlMarkers,
  summarizeTerminalControlMarkersIncremental,
  terminalOutputBatchSize,
  terminalOutputFlushDelay,
};
