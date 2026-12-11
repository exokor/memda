// The per-wire-type ws-dispatch rollup.
//
// The hub's LoAF bursts (`client-loaf-burst`, invoker `DOMWebSocket.onmessage`) are 7-8 consecutive
// onmessage scripts of ~13 ms each, and nothing anywhere said which WIRE TYPE spent that time:
// index.html's `ws.onmessage` does JSON.parse -> dispatchMessage unmeasured. This is that
// measurement -- browser-leg instrumentation only, one `ws-dispatch-rollup` client-diag beacon per
// window, and none at all in a window where no message arrived (an idle page stays silent).
// `recordWsDispatch(type, ms, bytes)` is called by the page once per parsed message.
//
// It lives in its own classically-loaded file rather than in client-health-main.js because that file
// is frozen at lint/file-size-freeze.json and may only shrink. It attaches itself to the EXISTING
// `window.ClientHealth` (loaded right after client-health-main.js), so the page's call site
// `window.ClientHealth?.recordWsDispatch?.(...)` is unchanged, and the beacon goes through the same
// `window.send` transport the page's other client rollups (`frame-apply-rollup`) use.
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) {
    root.ClientWsDispatchRollup = api;
    if (root.ClientHealth && typeof root.ClientHealth === 'object') {
      root.ClientHealth.recordWsDispatch = api.recordWsDispatch;
    }
  }
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  // ── ws-dispatch rollup ────────────────────────────────────────────────────────────
  //
  // Cost is O(1) per call and allocation-free after a type's first sighting (one Map lookup, one
  // integer add per counter): this runs INSIDE the script the burst is made of, so it must not
  // itself become part of the problem.
  const WS_DISPATCH_WINDOW_MS = 60000;
  // The per-type table is bounded: beyond this many distinct types every further one folds into
  // 'other', so a malformed/hostile wire type cannot grow the map without bound.
  const WS_DISPATCH_TYPE_CAP = 64;
  const WS_DISPATCH_TOP_LIMIT = 12;
  // The LoAF solo threshold: a dispatch above it is a frame the browser would flag on its own.
  const WS_DISPATCH_SLOW_MS = 16;
  const WS_DISPATCH_OTHER = 'other';
  // A bounded ring of
  // the raw (type, startMs, endMs) of the last dispatches, so a LoAF burst row can name the message
  // types that ran inside its frame (`typesInWindow`). 256 entries is far more than the 33 messages
  // the hub page sees in a frame; only the window string is ever sent.
  const WS_DISPATCH_RING_CAP = 256;
  const WS_TYPES_LIMIT = 8;
  const WS_TYPES_MAX_CHARS = 120;
  // One module-level accumulator: the page has exactly one socket. Every flush clears it.
  const wsDispatchByType = new Map();
  // The ring's slots are allocated once and then overwritten round-robin, so recording a dispatch
  // stays allocation-free after the first 256 (the file's whole reason for existing is that it runs
  // inside the very script the burst is made of). Order carries no meaning: `typesInWindow` reads
  // every slot's own timestamps.
  const wsDispatchRing = [];
  let wsDispatchRingCursor = 0;
  let wsDispatchMsgs = 0;
  let wsDispatchTotalMs = 0;
  let wsDispatchVisibleMsgs = 0;
  let wsDispatchMaxPerFrame = 0;
  let wsDispatchFrameMsgs = 0;
  let wsDispatchFramePending = false;
  let wsDispatchPerFrame = { '1': 0, '2-3': 0, '4-7': 0, '8+': 0 };
  let wsDispatchTimer = null;
  // requestOwnerFrame's slot: ONE pending frame-close per page, coalesced through the page's own
  // frame primitive so a hidden tab cannot queue a callback per message.
  const wsDispatchFrameSlot = {};

  function wsDispatchRoundedMs(value) {
    return Math.round((Number(value) || 0) * 10) / 10;
  }

  // The ring is stamped on the SAME clock the browser reports a LoAF frame's startTime/duration on
  // (performance.now()), so a burst row's [startTime, startTime + duration] can be compared with it
  // directly; Date.now() is only the fallback for a context with no `performance` (a plain require).
  function wsDispatchNowMs() {
    try {
      if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
        return performance.now();
      }
    } catch { /* expected: a clock probe must never break the dispatch path */ }
    return Date.now();
  }

  // The types whose
  // dispatch overlapped [startMs, endMs], as "sessions-delta:7,frame-v2:1" — count-sorted (ties by
  // name), at most 8 types and 120 characters, '' when nothing overlapped. LoAF cannot name the
  // message type (every script's sourceCharPosition is the one ws.onmessage handler), so this joins
  // the browser's own frame window with the ring above.
  // One ring slot per dispatch, overwriting the oldest once the ring is full: O(1), no allocation
  // after the first 256 calls.
  function wsDispatchRingPush(type, startMs, endMs) {
    let slot = wsDispatchRing[wsDispatchRingCursor];
    if (!slot) {
      slot = { type: '', startMs: 0, endMs: 0 };
      wsDispatchRing.push(slot);
    }
    slot.type = type;
    slot.startMs = startMs;
    slot.endMs = endMs;
    wsDispatchRingCursor = (wsDispatchRingCursor + 1) % WS_DISPATCH_RING_CAP;
  }

  function typesInWindow(startMs, endMs) {
    const start = Math.max(0, Number(startMs) || 0);
    const end = Math.max(start, Number(endMs) || 0);
    const counts = new Map();
    for (const entry of wsDispatchRing) {
      if (entry.endMs < start || entry.startMs > end) continue;
      counts.set(entry.type, (counts.get(entry.type) || 0) + 1);
    }
    if (!counts.size) return '';
    const rows = [...counts.entries()].sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1));
    const parts = [];
    let length = 0;
    for (const [type, count] of rows.slice(0, WS_TYPES_LIMIT)) {
      const part = type + ':' + count;
      const next = length === 0 ? part.length : length + 1 + part.length;
      if (next > WS_TYPES_MAX_CHARS) break;
      parts.push(part);
      length = next;
    }
    return parts.join(',');
  }

  function wsDispatchPerFrameBucket(count) {
    if (count <= 1) return '1';
    if (count <= 3) return '2-3';
    if (count <= 7) return '4-7';
    return '8+';
  }

  // Probe the bare page globals (a classic script's top-level bindings), never a captured one: this
  // file is loaded before the page is built, and the same code runs under a plain node `require`.
  function wsDispatchDocumentVisible() {
    try {
      return !(typeof document !== 'undefined' && document && document.visibilityState === 'hidden');
    } catch { /* expected: a visibility probe must never break the dispatch path */ return true; }
  }

  // Closes the count of the frame that just ended. maxPerFrame and the histogram only ever see
  // COMPLETE frames -- a frame boundary with nothing recorded since the previous one is not a sample.
  function closeWsDispatchFrame() {
    wsDispatchFramePending = false;
    const count = wsDispatchFrameMsgs;
    if (count <= 0) return;
    wsDispatchFrameMsgs = 0;
    if (count > wsDispatchMaxPerFrame) wsDispatchMaxPerFrame = count;
    wsDispatchPerFrame[wsDispatchPerFrameBucket(count)] += 1;
  }

  // One pending frame-close at a time, scheduled on the first record after a boundary.
  function scheduleWsDispatchFrameClose() {
    if (wsDispatchFramePending) return;
    wsDispatchFramePending = true;
    if (typeof requestOwnerFrame === 'function') {
      requestOwnerFrame(wsDispatchFrameSlot, 'wsDispatchFrame', closeWsDispatchFrame);
      return;
    }
    // No coalescing primitive in this context (a plain node require): the open frame is folded in
    // at flush time instead, so maxPerFrame stays honest without a frame boundary.
    wsDispatchFramePending = false;
  }

  // The frame the window boundary cut in half still happened: fold it in, then drop its pending
  // callback so the next window starts on a clean boundary.
  function foldOpenWsDispatchFrame() {
    try {
      if (typeof cancelOwnerFrame === 'function') cancelOwnerFrame(wsDispatchFrameSlot, 'wsDispatchFrame');
    } catch { /* expected: a frame cancel is best-effort */ }
    closeWsDispatchFrame();
  }

  function wsDispatchTopRows() {
    const rows = [];
    for (const [type, entry] of wsDispatchByType) {
      rows.push({
        type,
        n: entry.n,
        ms: wsDispatchRoundedMs(entry.ms),
        max: wsDispatchRoundedMs(entry.max),
        over16: entry.over16,
        bytes: entry.bytes,
        // How many of those bytes were the delta's `order` list.
        ...(type === 'sessions-delta' ? { orderBytes: entry.orderBytes } : {}),
      });
    }
    rows.sort((a, b) => (b.ms - a.ms) || (b.n - a.n) || (a.type < b.type ? -1 : 1));
    return rows.slice(0, WS_DISPATCH_TOP_LIMIT);
  }

  // The beacon names the session the page is on, exactly as the sibling `frame-apply-rollup` does
  // (public/js/state-sync-client/parts/01-verify-frame.js:559).
  function wsDispatchActiveSessionId() {
    try {
      return String((window._ctmState && window._ctmState.activeTab) || '');
    } catch { /* expected: a diagnostic beacon must not surface a probe failure */ }
    return '';
  }

  function resetWsDispatchRollup() {
    wsDispatchByType.clear();
    wsDispatchMsgs = 0;
    wsDispatchTotalMs = 0;
    wsDispatchVisibleMsgs = 0;
    wsDispatchMaxPerFrame = 0;
    wsDispatchFrameMsgs = 0;
    wsDispatchFramePending = false;
    wsDispatchPerFrame = { '1': 0, '2-3': 0, '4-7': 0, '8+': 0 };
    // The ring is a window of what just ran, not a history: a burst row is built at the frame's own
    // end (the tracker's cooldown is 30s), so a flush boundary can never cut one out of its window.
    wsDispatchRing.length = 0;
    wsDispatchRingCursor = 0;
  }

  // One beacon per window, and only for a window with something to say: messages AND (the page is
  // visible at flush time OR some of them arrived while it was). Counters reset on every flush --
  // sent or withheld -- so the window boundary stays honest.
  function flushWsDispatchRollup() {
    foldOpenWsDispatchFrame();
    const msgs = wsDispatchMsgs;
    const visibleMsgs = wsDispatchVisibleMsgs;
    const totalMs = wsDispatchTotalMs;
    const maxPerFrame = wsDispatchMaxPerFrame;
    const perFrame = wsDispatchPerFrame;
    const top = msgs > 0 ? wsDispatchTopRows() : [];
    resetWsDispatchRollup();
    if (msgs <= 0) return null;
    if (!visibleMsgs && !wsDispatchDocumentVisible()) return null;
    const details = {
      windowMs: WS_DISPATCH_WINDOW_MS,
      msgs,
      totalMs: wsDispatchRoundedMs(totalMs),
      maxPerFrame,
      perFrame,
      top,
    };
    try {
      const sendFn = typeof window !== 'undefined' ? window.send : null;
      if (typeof sendFn === 'function') {
        sendFn({ type: 'client-diag', id: wsDispatchActiveSessionId(), event: 'ws-dispatch-rollup', details });
      }
    } catch { /* expected: a beacon send failure must never affect the dispatch path */ }
    return details;
  }

  function ensureWsDispatchTimer() {
    if (wsDispatchTimer !== null) return;
    if (typeof setInterval !== 'function') return;
    try { wsDispatchTimer = setInterval(() => { flushWsDispatchRollup(); }, WS_DISPATCH_WINDOW_MS); }
    catch { /* expected: a timer failure only costs the periodic flush */ wsDispatchTimer = null; return; }
    if (wsDispatchTimer && typeof wsDispatchTimer.unref === 'function') wsDispatchTimer.unref();
  }

  function recordWsDispatch(type, ms, bytes, orderBytes) {
    const key = type === undefined || type === null ? '' : String(type);
    const bucket = wsDispatchByType.has(key) || wsDispatchByType.size < WS_DISPATCH_TYPE_CAP ? key : WS_DISPATCH_OTHER;
    let entry = wsDispatchByType.get(bucket);
    if (!entry) {
      entry = { n: 0, ms: 0, max: 0, over16: 0, bytes: 0, orderBytes: 0 };
      wsDispatchByType.set(bucket, entry);
    }
    const cost = Math.max(0, Number(ms) || 0);
    entry.n += 1;
    entry.ms += cost;
    entry.bytes += Math.max(0, Number(bytes) || 0);
    entry.orderBytes += Math.max(0, Number(orderBytes) || 0);
    if (cost > entry.max) entry.max = cost;
    if (cost > WS_DISPATCH_SLOW_MS) entry.over16 += 1;
    wsDispatchMsgs += 1;
    wsDispatchTotalMs += cost;
    if (wsDispatchDocumentVisible()) wsDispatchVisibleMsgs += 1;
    wsDispatchFrameMsgs += 1;
    // The dispatch's own [start, end] on the LoAF clock, for `typesInWindow`. The wire type is
    // the real one (never the folded 'other' bucket): attribution is the whole point of the ring, and
    // the ring's own cap bounds it.
    const endMs = wsDispatchNowMs();
    wsDispatchRingPush(key, Math.max(0, endMs - cost), endMs);
    scheduleWsDispatchFrameClose();
    ensureWsDispatchTimer();
  }

  return {
    recordWsDispatch,
    typesInWindow,
    _flushWsDispatchRollup: flushWsDispatchRollup,
    _resetWsDispatchRollup: resetWsDispatchRollup,
  };
});
