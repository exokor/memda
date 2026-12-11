'use strict';

// Observe-only probes for "the mirror believes the app has no mouse".
// Nothing here repairs, retries, or changes terminal behaviour.
//
//  * mirrorModesOfTerm(term): the mirror's own parsed modes in one small, JSON-safe object, so an
//    operator can read them with one GET instead of waiting for a browser frame.
//  * attachMirrorModeProbe(term, opts): parser-level timeline of the private modes that decide
//    alt-screen / mouse tracking. The CSI handlers always RETURN FALSE, so xterm still applies the
//    sequence itself; the probe only records what the parser was asked to do and whether the bytes
//    arrived as a seed (restore/handoff replay) or live.
const { mouseTrackingOfTerm, mouseEncodingOfTerm } = require('./state-sync/surface-mouse');

const OBSERVED_MODES = new Set([47, 1047, 1049, 1000, 1002, 1003, 1005, 1006, 1015, 1016, 1007]);
const COALESCE_MS = 250;
const MAX_CHANGES_PER_MESSAGE = 40;

function mirrorModesOfTerm(term) {
  const buf = term && term.buffer && term.buffer.active;
  return {
    bufferType: buf && buf.type === 'alternate' ? 'alternate' : 'normal',
    mouseTracking: mouseTrackingOfTerm(term),
    mouseEncoding: mouseEncodingOfTerm(term),
    cols: Number(term && term.cols) || 0,
    rows: Number(term && term.rows) || 0,
  };
}

// `entry` is the headless entry: a feed is a seed when the write in flight is a seed write
// (`_probeSeedWrite`, set per write -- writes are serialized per session) or when only seed bytes
// have ever been applied. Tests may pass `isSeed` instead.
// Caveat: `_probeSeedWrite` is set when a write is ENQUEUED, so a seed enqueued while a live write is still
// parsing can be attributed to the wrong feed for that one write; good enough for a timeline, not for proof.
function attachMirrorModeProbe(term, { sessionId, entry, isSeed, post, now = Date.now, setTimer = setTimeout }) {
  const seedNow = isSeed || (() => !!entry && (entry._probeSeedWrite === true
    || (entry.state.liveBytesSinceSeed === 0 && entry.state.seedBytes > 0)));
  let pending = [];
  let droppedChanges = 0; // changes past the per-message cap inside one window
  let timer = null;
  let lastPostAt = 0;

  function flush() {
    timer = null;
    if (!pending.length) return;
    const changes = pending;
    const dropped = droppedChanges;
    pending = [];
    droppedChanges = 0;
    lastPostAt = now();
    post({ type: 'mirror-mode-change', sessionId, changes, ...(dropped ? { dropped } : {}), at: lastPostAt });
  }

  function observe(params, set) {
    if (!Array.isArray(params)) return false;
    let seed = false;
    try { seed = !!seedNow(); } catch { /* expected: a probe failure must never affect the terminal */ }
    for (const p of params) {
      if (typeof p !== 'number' || !OBSERVED_MODES.has(p)) continue;
      if (pending.length < MAX_CHANGES_PER_MESSAGE) pending.push({ mode: p, set, seed });
      else droppedChanges += 1;
    }
    if (pending.length && !timer) {
      const wait = Math.max(0, COALESCE_MS - (now() - lastPostAt));
      timer = setTimer(flush, wait);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
    return false; // never consume: xterm still runs its own handler
  }

  const disposables = [
    term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => observe(params, true)),
    term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => observe(params, false)),
  ];
  return {
    flush,
    dispose() {
      if (timer) { clearTimeout(timer); timer = null; }
      for (const d of disposables) { try { d.dispose(); } catch { /* expected: already disposed with the terminal */ } }
    },
  };
}

module.exports = { mirrorModesOfTerm, attachMirrorModeProbe, OBSERVED_MODES };
