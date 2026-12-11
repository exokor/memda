'use strict';
// State-sync frame-rate pure core.
//
// Mosh synchronizes screen state "at a controlled frame rate" so a flooding session can't drown the
// client. We emit at most one frame per interval: a fast interactive floor (minIntervalMs, ~60fps) for
// responsiveness, and a slower ceiling (maxIntervalMs, ~20fps) while output is flooding — coalescing a
// burst into one diff per tick instead of N writes. This is what makes the giant-session reflow-freeze
// fix STRUCTURAL rather than a patch.
//
// Pure + deterministic: the caller passes `now` and a mutable `state = { lastEmitAt }`.

function frameDue(state, now, opts) {
  const min = Number(opts && opts.minIntervalMs) || 16;   // ~60fps interactive floor
  const max = Number(opts && opts.maxIntervalMs) || 50;   // ~20fps flood ceiling
  const interval = (opts && opts.flooding) ? Math.max(min, max) : min;
  return (now - Number((state && state.lastEmitAt) || 0)) >= interval;
}

function noteEmit(state, now) {
  if (state) state.lastEmitAt = now;
}

// Sliding-window output-rate flood detector. Record output volume per write; "flooding" when the
// bytes in the last `windowMs` exceed `floodBytes`, so the emitter drops to the slower frame ceiling
// under a burst (a giant session can't drown the client — the reflow-freeze fix, made structural).
function noteOutput(state, bytes, now) {
  if (!state) return;
  if (!state.samples) state.samples = [];
  state.samples.push([now, Number(bytes) || 0]);
}
function isFlooding(state, now, opts) {
  if (!state || !state.samples) return false;
  const windowMs = Number(opts && opts.windowMs) || 200;
  const threshold = Number(opts && opts.floodBytes) || 16384; // ≥16 KB / 200 ms ⇒ flooding
  const cutoff = now - windowMs;
  let sum = 0;
  const kept = [];
  for (const s of state.samples) { if (s[0] >= cutoff) { sum += s[1]; kept.push(s); } }
  state.samples = kept;
  return sum >= threshold;
}

// Trailing-edge debounce with a max-wait cap — how long to wait before emitting the SETTLED frame.
// A single keystroke makes a TUI repaint that arrives as several PTY reads; emitting on the FIRST read
// (leading edge) wastes the frame on a half-painted screen and then the rate floor delays the read that
// actually carries the new char. Instead we coalesce: emit `settleMs` after the LAST write (quiet), but
// never later than `maxWait` after the FIRST un-emitted write (so continuous output still streams at the
// ceiling instead of starving). Interactive (not flooding): tiny settle (~8ms) + a min-interval cap ⇒
// the char shows in ~10-16ms. Flooding: settle + cap both = the slow ceiling ⇒ one coalesced frame/tick.
// state = { firstPendingAt } (ms of the first write since the last emit). Pure: caller passes `now`.
function settleDelay(state, now, opts) {
  // A visible mirror revision carrying newly echoed input keeps the interactive
  // deadline even when unrelated provider output has crossed the flood threshold.
  // It is still trailing-edge coalesced; this only selects the 8-16 ms budget
  // instead of the 50 ms bulk-output budget.
  const flooding = !!(opts && opts.flooding) && !(opts && opts.interactive);
  const min = Number(opts && opts.minIntervalMs) || 16;
  const max = Number(opts && opts.maxIntervalMs) || 50;
  let settle;
  let maxWait;
  if (opts && opts.interactive) {
    settle = Math.max(1, Number(opts.interactiveSettleMs) || Number(opts.settleMs) || 8);
    maxWait = Math.max(settle, Number(opts.interactiveMaxWaitMs) || min);
  } else if (flooding) {
    settle = maxWait = max;          // visible flood ⇒ coalesce at the ceiling
  } else {
    settle = Number(opts && opts.settleMs) || 8; // visible interactive ⇒ snappy trailing settle
    maxWait = min;
  }
  const firstPending = Number(state && state.firstPendingAt) || now;
  const dueAt = Math.min(now + settle, firstPending + maxWait);
  return Math.max(0, dueAt - now);
}


// The box's
// per-minute count of emitter `window-full` refusals, split by delivery kind (relayed vs local). It is
// the go/stop evidence (relayed deliveries refusing in >= 5 % of typing minutes).
// Report-only: nothing reads it to decide a delivery. Kept out of lib/state-sync/frame-emitter.js
// (at its file-size ceiling) and folded here so the pool host loads no extra module; the emitter only calls `note(delivery)` at its one refusal site.
//
// Delivery kind: the injected `isRelayed(clientId, socketGeneration)` when the caller wires one (the
// same (clientId, socketGeneration) shape as the emitter's `isDeliveryViewing`). Without it, the
// delivery's own measured ack RTT decides, on its own boundary (srtt < 50 ms is local); a
// delivery with no RTT sample yet counts as relayed, because a refusal needs 8 unacked frames and a
// local delivery's first ack lands within milliseconds.

const WINDOW_REFUSAL_ROLLUP_MS = 60_000;
const LOCAL_SRTT_MS = 50;

function _deliveryIsRelayed(delivery, isRelayed) {
  if (typeof isRelayed === 'function') {
    return !!isRelayed(String((delivery && delivery.clientId) || ''), Number((delivery && delivery.socketGeneration) || 0));
  }
  const s = (delivery && delivery.state) || {};
  if (!Number(s.rttSamples)) return true;
  return Number(s.srttMs) >= LOCAL_SRTT_MS;
}

// createWindowRefusalRollup({ now, isRelayed, onRollup }) -> { note, snapshot, emitterApi }.
// `onRollup(row)` receives one row per delivery kind with at least one refusal when a minute closes:
// { windowMs, minuteStart, relayed: true|false, windowFullRefusals }. A minute closes on the first
// note() or snapshot() after it ended (no timer of its own).
function createWindowRefusalRollup(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const isRelayed = options.isRelayed;
  const onRollup = typeof options.onRollup === 'function' ? options.onRollup : null;
  let minuteStart = null; // null until the first note/snapshot opens a minute
  let relayed = 0;
  let local = 0;
  let last = [];

  function roll(t) {
    const start = t - (t % WINDOW_REFUSAL_ROLLUP_MS);
    if (start === minuteStart) return;
    if (minuteStart !== null && (relayed || local)) {
      last = [[true, relayed], [false, local]].filter(([, n]) => n > 0)
        .map(([kind, n]) => ({ windowMs: WINDOW_REFUSAL_ROLLUP_MS, minuteStart, relayed: kind, windowFullRefusals: n }));
      if (onRollup) {
        for (const row of last) {
          try { onRollup(row); } catch { /* expected: a report-only sink must never affect the emitter */ }
        }
      }
    }
    minuteStart = start;
    relayed = 0;
    local = 0;
  }

  function note(delivery) {
    roll(Number(now()) || 0);
    if (_deliveryIsRelayed(delivery, isRelayed)) relayed += 1;
    else local += 1;
  }

  // The open minute's counts plus the rows of the last closed minute that had any refusal.
  function snapshot(at) {
    roll(Number(at === undefined ? now() : at) || 0);
    return { windowMs: WINDOW_REFUSAL_ROLLUP_MS, minuteStart, relayed, local, last: last.slice() };
  }

  return { note, snapshot, emitterApi: () => ({ getWindowRefusalRollup: snapshot }) };
}

module.exports = { frameDue, noteEmit, noteOutput, isFlooding, settleDelay, createWindowRefusalRollup, WINDOW_REFUSAL_ROLLUP_MS, LOCAL_SRTT_MS };
