'use strict';
// Track a full-screen TUI's input modes from the RAW pty stream — authoritatively, BEFORE the server
// strips mouse-tracking enables from the browser fan-out (server.js ~26455). The client uses this signal
// to forward the wheel to the PTY for alt-screen / mouse-mode apps (Codex; Claude "fullscreen rendering"),
// which own their viewport and have no terminal scrollback to scroll. Pure + cumulative across chunks.
//
//   altScreen — alternate screen buffer active: DECSET ?1049 / ?1047 / ?47
//   appMouse  — app requested mouse tracking: ?1000 (click) / ?1002 (button) / ?1003 (any-event)
//   mouseEnc  — 'SGR' when ?1006 is active, else 'DEFAULT' (X10)
//
// DECSETs can arrive with multiple params in one sequence (`\x1b[?1000;1006;1049h`) and can be torn
// across two PTY chunks (a chunk ending in a bare `\x1b` or a partial `\x1b[?1049` with the terminating
// `h`/`l` arriving in the NEXT chunk). Missing either poisons the mode state (e.g. altScreen stuck
// false while the PTY is genuinely in alt), so the returned state also carries a `pending` string: the
// trailing incomplete private-mode prefix carried forward to be prepended to the next chunk. `pending`
// is scan-internal bookkeeping, not an input mode — tuiModesChanged() ignores it.
//
// Mouse-TRACKING truth no longer comes
// from this scanner. It is now minted by the headless mirror's own parsed modes and carried on every
// keyframe and delta as `frame.surface.mouse` (lib/state-sync/surface-mouse.js), because a byte scan
// structurally cannot see the DECSETs of an ADOPTED pty that entered its modes before this server
// process existed. This scanner is kept deliberately: its remaining jobs are the low-latency
// change-triggered `tui-mode` broadcast that beats the first frame, and the SGR-vs-X10 encoding hint
// for that pre-frame window. Do not delete it, and do not "fix" a disagreement between the two by
// making the client prefer this one — precedence is the frame first.

const DEFAULT_MODES = { altScreen: false, appMouse: false, mouseEnc: 'DEFAULT' };

// A trailing incomplete private-mode escape prefix: bare `\x1b`, `\x1b[`, `\x1b[?`, or
// `\x1b[?123;4` with no terminating h/l yet. Anchored to the end of the scanned text.
const TRAILING_INCOMPLETE_DECSET_RE = /\x1b(?:\[(?:\?[\d;]*)?)?$/;
const MAX_PENDING_LEN = 32; // longer than any real DECSET param list — not worth carrying.

// scanTuiInputModes(prev, chunk) -> next modes (does not mutate prev).
function scanTuiInputModes(prev, chunk) {
  const s = {
    altScreen: !!(prev && prev.altScreen),
    appMouse: !!(prev && prev.appMouse),
    mouseEnc: (prev && prev.mouseEnc) || 'DEFAULT',
  };
  const prevPending = (prev && prev.pending) || '';
  if (typeof chunk !== 'string') return { ...s, pending: prevPending };
  // Cheap early-return path, kept correct for torn escapes: only skip the scan when there is
  // nothing carried over AND this chunk can neither complete nor start a torn sequence (no ESC
  // byte at all). If prevPending is non-empty, or the chunk contains a bare `\x1b`, fall through
  // to the full scan below (torn sequences may lack the literal '\x1b[?' substring in isolation).
  if (!prevPending && chunk.indexOf('\x1b') < 0) return { ...s, pending: '' };
  const text = prevPending + chunk;
  const re = /\x1b\[\?([\d;]+)(h|l)/g;
  let m;
  while ((m = re.exec(text))) {
    const on = m[2] === 'h';
    for (const n of m[1].split(';')) {
      if (n === '1049' || n === '1047' || n === '47') s.altScreen = on;
      else if (n === '1000' || n === '1002' || n === '1003') s.appMouse = on;
      else if (n === '1006') s.mouseEnc = on ? 'SGR' : 'DEFAULT';
    }
  }
  const tornMatch = TRAILING_INCOMPLETE_DECSET_RE.exec(text);
  const pending = (tornMatch && tornMatch[0].length <= MAX_PENDING_LEN) ? tornMatch[0] : '';
  return { ...s, pending };
}

// Did the mode state meaningfully change (so the server should re-broadcast)? Compares ONLY the
// input-mode fields — `pending` is scan bookkeeping for torn escapes, never a broadcastable mode.
function tuiModesChanged(a, b) {
  a = a || DEFAULT_MODES;
  b = b || DEFAULT_MODES;
  return a.altScreen !== b.altScreen || a.appMouse !== b.appMouse || a.mouseEnc !== b.mouseEnc;
}

module.exports = { scanTuiInputModes, tuiModesChanged, DEFAULT_MODES };
