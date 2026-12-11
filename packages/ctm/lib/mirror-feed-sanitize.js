'use strict';

// Option B (state-sync) scroll-up fidelity — hosted mirror feed sanitizer.
//
// Under state-sync the client renders VIEWPORT-ONLY frames; its scrollback comes solely from
// the byte-path snapshot, which is serialized from the session's headless MIRROR. If that mirror
// honors an erase-saved-lines (ESC[3J) that the agent emits on resume/redraw, the mirror's seeded
// scrollback is wiped, every snapshot becomes viewport-only, and the user cannot scroll up.
//
// The primary process already strips ESC[3J for non-Codex agents before feeding ITS in-process
// headless worker (server.js `shouldStripEraseScrollback`, kept because "older shell/Claude replay
// paths rely on scrollback not being wiped"). But hosted PTYs (the default) feed their EMBEDDED
// mirror directly in the session-host process, raw — so that protection never reached them. This
// helper ports the exact rule to the hosted feed: strip standalone ESC[3J for everyone except
// Codex, while preserving it inside complete synchronized full-clear frames so stale TUI
// redraws can still be atomically replaced.
//
// Only the live PTY->mirror feed is sanitized; the raw byte stream sent to the client is unchanged,
// and the restore seed (initialHeadlessData) is never passed through here.

const { detectAgentType } = require('./agent-capabilities');
const {
  coalesceSyncFrames,
  _tokenize: tokenizeSyncFrames,
  SYNC_ON,
  SYNC_OFF,
} = require('./coalesce-sync-frames');

const ERASE_SCROLLBACK = '\x1b[3J';
const ERASE_SCROLLBACK_RE = /\x1b\[3J/g;
const DEFAULT_REDRAW_DELAY_MS = 4;
const DEFAULT_REDRAW_MAX_DELAY_MS = 50;

// Codex is the lone agent that wants ESC[3J honored by the mirror; everyone else (Claude, shells,
// gemini, etc.) relies on scrollback NOT being wiped. Null/unknown cmd defaults to stripping.
function shouldStripEraseScrollbackForMirror(cmd) {
  return detectAgentType(cmd || '') !== 'codex';
}

function stripEraseScrollbackExceptSyncFullClear(data) {
  const input = String(data);
  if (input.indexOf(ERASE_SCROLLBACK) < 0) return data;
  if (input.indexOf('\x1b[?2026h') < 0) return input.replace(ERASE_SCROLLBACK_RE, '');
  const segments = tokenizeSyncFrames(input);
  if (!segments.length) return input.replace(ERASE_SCROLLBACK_RE, '');
  let out = '';
  for (const segment of segments) {
    // A complete synchronized frame that begins with a full-screen clear is an
    // intentional atomic replacement. Keeping its 3J lets the mirror drop stale
    // composer redraws exactly like a real terminal would, while standalone
    // Claude resume clears still preserve seeded scrollback.
    out += segment.type === 'frame' && segment.fullClear
      ? segment.text
      : segment.text.replace(ERASE_SCROLLBACK_RE, '');
  }
  return out;
}

// Pure: returns `data` with ESC[3J removed when the agent is non-Codex, else `data` unchanged.
// Non-string input and ESC[3J-free input are returned as-is (fast path).
function sanitizeHostedMirrorFeed(data, cmd) {
  if (!data || typeof data !== 'string') return data;
  if (!shouldStripEraseScrollbackForMirror(cmd)) return data;
  if (data.indexOf(ERASE_SCROLLBACK) < 0) return data;
  return stripEraseScrollbackExceptSyncFullClear(data);
}

function sanitizeAndCoalesceHostedMirrorFeed(data, cmd) {
  return coalesceSyncFrames(sanitizeHostedMirrorFeed(data, cmd));
}

// The app's mouse-tracking ENABLES. Stripped from the BROWSER copy only: un-stripping them would
// activate the client xterm's own mouse protocol, which then encodes clicks and drags as reports and
// destroys text selection in the browser. The MIRROR must keep them -- it is the
// authority for `frame.surface.mouse`, read from its parsed `term.modes.mouseTrackingMode`, and
// a mirror that never sees an enable parses no mouse mode at all.
const MOUSE_ENABLE_DECSET_RE = /\x1b\[\?100[0236]h|\x1b\[\?1015h/g;

// ONE pty chunk, TWO feeds. Both legacy in-process pty handlers (lib/session-create/response.js and
// the attached feed in server.js) call this so the split rule lives in one place.
//
// The ORDER is load-bearing and is the original order on purpose: strip FIRST, then sanitize.
// stripEraseScrollbackExceptSyncFullClear keeps an ESC[3J only when a DEC-2026 frame's content
// BEGINS with a full-screen clear, and that test is prefix-anchored. For a chunk like
// `ESC[?2026h ESC[?1002h ESC[2J ESC[3J ... ESC[?2026l`, stripping the DECSET first leaves the frame
// beginning with ESC[2J (fullClear true, 3J KEPT); sanitizing first leaves the DECSET in front of
// the clear (fullClear false, 3J stripped). The browser copy also reaches the persisted
// scrollback_log via outputBuf/flushOutput, so the browser stream must stay byte-identical to what
// it was before mouse mode became surface state. The mirror copy is sanitized from the RAW chunk,
// which is what the mirror has always wanted.
function splitMirrorAndBrowserChunks(terminalData, cmd) {
  // Same fast-path gate the two call sites used inline: no CSI at all means neither transform can
  // do anything, and both feeds are the chunk itself.
  if (typeof terminalData !== 'string' || terminalData.indexOf('\x1b[') < 0) {
    return { mirror: terminalData, browser: terminalData };
  }
  return {
    mirror: sanitizeHostedMirrorFeed(terminalData, cmd),
    browser: sanitizeHostedMirrorFeed(terminalData.replace(MOUSE_ENABLE_DECSET_RE, ''), cmd),
  };
}

function _hasSyncFrameControl(data) {
  const text = String(data || '');
  return text.includes(SYNC_ON) || text.includes(SYNC_OFF);
}

function _hasCursorRedrawControl(data) {
  return /\x1b\[[0-9;]*A|\x1b\[[0-9;]*J/.test(String(data || ''));
}

function createHostedMirrorFeedCoalescer(options = {}) {
  const deliver = typeof options.deliver === 'function' ? options.deliver : () => {};
  const cmd = options.cmd;
  const delayMs = Number.isFinite(options.delayMs) ? Math.max(0, options.delayMs) : 250;
  const maxDelayMs = Number.isFinite(options.maxDelayMs) ? Math.max(delayMs, options.maxDelayMs) : 1500;
  // Non-synchronized cursor/full-screen redraws are interactive echo. Keep the default below
  // a visible typing frame; the longer DEC-2026 torn-frame safety timer is on its own path.
  const redrawDelayMs = Number.isFinite(options.redrawDelayMs)
    ? Math.max(0, options.redrawDelayMs)
    : DEFAULT_REDRAW_DELAY_MS;
  const redrawMaxDelayMs = Number.isFinite(options.redrawMaxDelayMs)
    ? Math.max(redrawDelayMs, options.redrawMaxDelayMs)
    : DEFAULT_REDRAW_MAX_DELAY_MS;
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : setTimeout;
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : clearTimeout;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const protectIncompleteOnFlush = options.protectIncompleteOnFlush !== false;
  let buffer = '';
  let timer = null;
  let startedAt = 0;

  const command = () => (typeof cmd === 'function' ? cmd() : cmd);
  const clear = () => {
    if (timer) {
      try { clearTimer(timer); } catch {}
      timer = null;
    }
  };
  // Always delivers whatever is buffered — there is no cross-chunk "hold until a later
  // full-clear supersedes it" veto. Complete synchronized frames must reach the mirror
  // promptly; per-batch supersede of stale frames still happens inside
  // sanitizeAndCoalesceHostedMirrorFeed -> coalesceSyncFrames for frames that land in the
  // SAME delivered batch ahead of a full-clear.
  const flush = (opts = {}) => {
    // Parent control traffic (ACKs, visibility, keyframe requests) is not a
    // render boundary. Keep an open DEC-2026 block buffered unless lifecycle
    // teardown or the existing safety deadline explicitly forces a drain.
    if (protectIncompleteOnFlush && !opts.force && buffer.includes(SYNC_ON) && !buffer.includes(SYNC_OFF)) return false;
    clear();
    if (!buffer) return false;
    const batch = buffer;
    // The batch's FIRST-byte
    // time, not the drain time -- a held/buffered batch was received when its first byte arrived,
    // and the hold is exactly the delay this stamp exists to expose. Captured before `startedAt`
    // is cleared below.
    const receivedAt = startedAt || now();
    buffer = '';
    startedAt = 0;
    deliver(sanitizeAndCoalesceHostedMirrorFeed(batch, command()), { receivedAt });
    return true;
  };
  const arm = (ms, opts = {}) => {
    if (timer && !opts.reset) return;
    if (timer) {
      try { clearTimer(timer); } catch {}
      timer = null;
    }
    timer = setTimer(() => {
      timer = null;
      flush({ force: true });
    }, Math.max(0, ms));
    if (timer && typeof timer.unref === 'function') timer.unref();
  };
  const feed = (data) => {
    const text = String(data || '');
    if (!text) return false;
    const hasSyncControl = _hasSyncFrameControl(text);
    const hasRedrawControl = _hasCursorRedrawControl(text);
    if (!buffer && !hasSyncControl && !hasRedrawControl) {
      // The immediate path was never held, so its receipt time IS now.
      deliver(sanitizeHostedMirrorFeed(text, command()), { receivedAt: now() });
      return true;
    }
    if (!startedAt) startedAt = now();
    buffer += text;
    if (!hasSyncControl && !_hasSyncFrameControl(buffer)) {
      // Pure non-synchronized cursor/full-screen redraw batching, unaffected by
      // the synchronized-frame handling below.
      if (now() - startedAt >= redrawMaxDelayMs) return flush();
      arm(redrawDelayMs, { reset: true });
      return false;
    }
    if (!buffer.includes(SYNC_OFF)) {
      // Incomplete leading frame: no complete synchronized frame exists yet at all. Wait for
      // it to close, but bound the wait by maxDelayMs so a torn frame that never completes
      // cannot stall the mirror forever — arm the smaller of the 2000ms safety window and the
      // time remaining until maxDelayMs elapses from the first byte of this buffer.
      const elapsed = now() - startedAt;
      if (elapsed >= maxDelayMs) return flush({ force: true });
      arm(Math.min(2000, maxDelayMs - elapsed), { reset: true });
      return false;
    }
    // At least one complete synchronized frame is available. Split at the LAST SYNC_OFF:
    // everything up to and including it is complete and deliverable NOW (per-batch supersede
    // of stale frames ahead of a full-clear still happens in sanitizeAndCoalesceHostedMirrorFeed).
    // Only the trailing remainder (a new, possibly-incomplete frame) stays buffered.
    const lastOff = buffer.lastIndexOf(SYNC_OFF);
    const prefix = buffer.slice(0, lastOff + SYNC_OFF.length);
    const trailing = buffer.slice(lastOff + SYNC_OFF.length);
    buffer = trailing;
    // This prefix came out of the same buffer as flush()'s batch, so it carries
    // the same first-byte time. `startedAt` is still live here when `trailing` is non-empty; the
    // `|| now()` fallback only covers a zeroed clock.
    deliver(sanitizeAndCoalesceHostedMirrorFeed(prefix, command()), { receivedAt: startedAt || now() });
    if (trailing) {
      // Keep startedAt running for the trailing incomplete fragment and re-arm the safety timer.
      arm(2000, { reset: true });
    } else {
      startedAt = 0;
      clear();
    }
    return true;
  };

  return {
    feed,
    flush,
    hasPending: () => !!buffer,
  };
}

module.exports = {
  createHostedMirrorFeedCoalescer,
  sanitizeAndCoalesceHostedMirrorFeed,
  sanitizeHostedMirrorFeed,
  splitMirrorAndBrowserChunks,
  MOUSE_ENABLE_DECSET_RE,
  shouldStripEraseScrollbackForMirror,
  stripEraseScrollbackExceptSyncFullClear,
  ERASE_SCROLLBACK,
  ERASE_SCROLLBACK_RE,
};
