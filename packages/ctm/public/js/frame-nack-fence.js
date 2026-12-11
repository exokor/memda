(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FrameNackFence = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  //
  // Pure viewport fence derivation for rejected frames. The server needs the client's current
  // grid and StateSync phase to decide whether a replacement snapshot is useful. Terminal
  // activation epochs and payload serials are not part of the StateSync protocol. The caller
  // (public/index.html's _sendStateSyncFrameReceipt) is responsible for reading the live values
  // off the session object and handing them here; this function only coerces and defaults.
  //
  // Numeric coercion + defaulting means this NEVER throws on its own -- Number(undefined) is
  // NaN, `NaN || 0` is 0. The caller additionally wraps the whole derivation in a try/catch (a
  // missing/partial session object reaching in via optional chaining still can't throw here, but
  // the caller's wrapper is the belt to this suspender (the "must NEVER throw" rule).
  function num(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, n) : fallback;
  }

  function safeString(value) {
    try {
      return value ? String(value) : '';
    } catch (_) {
      return '';
    }
  }

  function deriveFrameNackFence(input) {
    const src = (input && typeof input === 'object') ? input : {};
    return {
      viewportCols: num(src.cols, 0),
      viewportRows: num(src.rows, 0),
      phase: safeString(src.phase),
    };
  }

  // Preserve only bounded structural state for a rejected frame. This is captured before a
  // terminal settlement can advance the client watermark; it contains no terminal payload.
  function deriveStateSyncNackEvidence(session, message) {
    const frame = (message && typeof message === 'object') ? message : {};
    const boundedInteger = (value) => {
      const numeric = Number(value);
      return Number.isFinite(numeric)
        ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(numeric)))
        : 0;
    };
    const baseSeq = boundedInteger(frame.baseSeq);
    return {
      baseSeq,
      clientLastSeq: boundedInteger(session?._stateSyncBaseline?.seq),
      cols: boundedInteger(frame.surface?.cols ?? frame.cols),
      rows: boundedInteger(frame.surface?.rows ?? frame.rows),
      kind: baseSeq === 0 ? 'keyframe' : 'delta',
    };
  }

  return { deriveFrameNackFence, deriveStateSyncNackEvidence };
});
