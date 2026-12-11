'use strict';
// Name, per session, WHEN the app's mouse-tracking mode flipped and WHETHER the out-of-band
// `tui-mode` WebSocket channel would have missed that flip.
//
// Why the second half is the whole point. Mouse-tracking truth reaches the browser today only via
// `tui-mode`, which is scanned from the RAW pty chunk in the main process
// (lib/session-create/response.js) and broadcast on change, with an attach-time replay
// (server.js handleAttach). That channel structurally misses:
//   * an ADOPTED pty, whose ?1000h/?1006h were emitted before this server process existed, so no
//     chunk this process ever saw contains them;
//   * a DECSET torn across chunks in a way the scanner's `pending` carry-over did not recover.
// The headless mirror's own parsed `term.modes.mouseTrackingMode` misses neither, because the
// mirror is fed the UNSTRIPPED stream and replays the whole adopted backlog through a real parser.
// So a disagreement between the two is exactly the measurement this is asked to produce, and it is
// produced from real traffic rather than from a guess.
//
// This module is pure bookkeeping. It records; it never repairs, retries, or re-asks.
// Callers pass the mirror-minted `frame.surface.mouse` and the session's current `_tuiModes`.

// One vocabulary for the whole field: the diagnostic records exactly the values the surface
// carries, so an operator reading a `mouse-mode` row and an engineer reading a frame see the
// same spelling. An unrecognised value folds onto the fail-closed default rather than being
// recorded as if it meant something.
const { normalizeMouseTracking, normalizeMouseEncoding } = require('./surface-mouse');

const DEFAULT_THROTTLE_MS = 10000; // mirrors the input-dropped diagnostic throttle in server.js
const DEFAULT_MAX_SESSIONS = 512;

function createMouseModeFlipTracker(opts) {
  const o = opts || {};
  const now = typeof o.now === 'function' ? o.now : Date.now;
  const throttleMs = Number(o.throttleMs) > 0 ? Number(o.throttleMs) : DEFAULT_THROTTLE_MS;
  const maxSessions = Number(o.maxSessions) > 0 ? Number(o.maxSessions) : DEFAULT_MAX_SESSIONS;
  const bySession = new Map(); // sessionId -> { tracking, lastRecordAt, pendingFlips }

  // Returns the diagnostic detail object when THIS observation is a reportable tracking flip,
  // null otherwise. Cheap enough to call on every relayed frame: one Map get plus a string compare
  // on the overwhelmingly common no-flip path.
  function note(sessionId, observation) {
    const id = String(sessionId || '');
    if (!id) return null;
    const o2 = observation || {};
    const tracking = normalizeMouseTracking(o2.tracking);
    const encoding = normalizeMouseEncoding(o2.encoding);
    let entry = bySession.get(id);
    if (!entry) {
      // Cap the map so a worker that outlives thousands of sessions cannot grow it without bound.
      // Map iteration is insertion-ordered, so the first key is the oldest.
      while (bySession.size >= maxSessions) bySession.delete(bySession.keys().next().value);
      entry = { tracking: null, lastRecordAt: 0, pendingFlips: 0 };
      bySession.set(id, entry);
    }
    const firstObservation = entry.tracking === null;
    if (!firstObservation && entry.tracking === tracking) return null;
    const previousTracking = firstObservation ? 'unknown' : entry.tracking;
    entry.tracking = tracking;
    // A session's FIRST observation is only interesting when the mirror already has a mouse: that
    // is the adopted-pty / late-join case. "A plain shell never asked for the mouse" is
    // the overwhelming majority of sessions and must stay silent.
    // Probe exception: a Codex/Claude TUI that the mirror believes has no mouse on its FIRST
    // observation is the "mirror lost the mouse" case, so that one is recorded.
    const agentKind = o2.agentKind === 'codex' || o2.agentKind === 'claude' ? o2.agentKind : '';
    if (firstObservation && tracking === 'none' && !agentKind) return null;
    entry.pendingFlips += 1;
    const t = now();
    if (entry.lastRecordAt && (t - entry.lastRecordAt) < throttleMs) return null;
    entry.lastRecordAt = t;
    const flipsSinceLastRecord = entry.pendingFlips;
    entry.pendingFlips = 0;
    const tuiAppMouse = !!o2.tuiAppMouse;
    return {
      tracking,
      previousTracking,
      encoding,
      firstObservation,
      tuiAppMouse,
      tuiMouseEnc: String(o2.tuiMouseEnc || 'DEFAULT'),
      // The gate, stated as a boolean: the byte scanner and the parsed mirror disagree about
      // whether this app wants the mouse at all, in either direction.
      tuiChannelWouldMiss: (tracking !== 'none') !== tuiAppMouse,
      agentKind,
      frameKind: String(o2.frameKind || ''),
      seq: Math.max(0, Number(o2.seq) || 0),
      flipsSinceLastRecord,
    };
  }

  function forget(sessionId) {
    bySession.delete(String(sessionId || ''));
  }

  function size() {
    return bySession.size;
  }

  return { note, forget, size };
}

module.exports = {
  createMouseModeFlipTracker,
};
