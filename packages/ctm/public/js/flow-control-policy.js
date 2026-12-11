// Client-side flow-control watermark policy.
//
// xterm.js renders far slower than a coding agent can dump output (5-35 MB/s vs
// instantaneous bursts). CTM used to handle the overflow by DROPPING the batch on
// the server and repairing via a serialized snapshot — which leaves the live frame
// half-painted (a line cut off, a blank gap, a garbled footer) until the repair
// lands. Instead, the client tracks how many received-but-not-yet-rendered bytes
// are backed up in its writer; when that crosses a HIGH watermark it asks the
// server to pause the PTY, and once it drains below a LOW watermark it asks to
// resume. The PTY then applies real kernel backpressure to the child — bytes are
// never dropped, so there is no half-painted frame to repair. This mirrors the
// xterm.js flow-control guide (high/low watermark pause/resume).
//
// Pure decision logic (no DOM, no timers) so node tests can drive it directly.
(function (global) {
  'use strict';

  var DEFAULTS = {
    // 128KB backed up -> pause. Matches the xterm.js flow-control guide.
    highWatermark: 131072,
    // 16KB -> resume. A wide gap (8x) prevents pause/resume flapping on a steady
    // stream that hovers near the high mark.
    lowWatermark: 16384,
  };

  function _num(v, fallback) {
    var n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  }

  // opts: { pendingBytes, paused, interactiveRecent, highWatermark?, lowWatermark? }
  // -> 'pause' | 'resume' | 'none'
  //
  // interactiveRecent suppresses NEW pauses (never an in-flight resume): a redraw
  // burst right after a keystroke must stay snappy, and such frames are small
  // anyway, so they should never trip backpressure.
  function decide(opts) {
    var o = opts || {};
    var pending = _num(o.pendingBytes, 0);
    if (!o.seedExempt) pending += _num(o.seedPendingBytes, 0);
    var paused = !!o.paused;
    var high = _num(o.highWatermark, DEFAULTS.highWatermark);
    var low = _num(o.lowWatermark, DEFAULTS.lowWatermark);
    if (!paused && pending >= high && !o.interactiveRecent) return 'pause';
    if (paused && pending <= low) return 'resume';
    return 'none';
  }

  function pendingByteAccounting(opts) {
    var o = opts || {};
    var livePendingBytes = _num(o.livePendingBytes, 0);
    var seedPendingBytes = _num(o.seedPendingBytes, 0);
    var incomingBytes = _num(o.incomingBytes, 0);
    if (String(o.source || '') === 'seed' && o.seedExempt) {
      seedPendingBytes += incomingBytes;
    } else {
      livePendingBytes += incomingBytes;
    }
    return {
      livePendingBytes: livePendingBytes,
      seedPendingBytes: seedPendingBytes,
      watermarkBytes: livePendingBytes + (o.seedExempt ? 0 : seedPendingBytes),
    };
  }

  var api = { DEFAULTS: DEFAULTS, decide: decide, pendingByteAccounting: pendingByteAccounting };
  global.FlowControlPolicy = api;
  // Dual-environment: node tests require this same file.
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
