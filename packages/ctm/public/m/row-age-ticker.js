'use strict';

// GitHub's <relative-time> pattern, adapted to a no-build classic script: ONE shared timer rewrites
// every `[data-age-ms]` span's TEXT while the page is visible, so a list drawn 12 minutes ago never
// keeps saying "12m ago". It never rebuilds rows — only text nodes change —
// so the render path, scroll position and anchors are untouched (no re-render on a timer).
//
// Tick cadence: 1 s while any age is under a minute, else the next minute boundary (aligned, so the
// "1m ago → 2m ago" step lands on the minute the user expects). Classic script: window.CTMRowAgeTicker,
// and module.exports for the node tests.
(function exposeRowAgeTicker(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMRowAgeTicker = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createRowAgeTickerModule() {
  const SECOND_MS = 1000;
  const MINUTE_MS = 60_000;
  const FRESH_AGE_MS = 60_000;

  // Read the attribute exactly as public/m/session-row.js writes it — a finite
  // number (epoch ms) or a Date.parse-able string. Anything else is UNPARSEABLE: null, and the tick
  // then leaves that span's text ALONE, so the ticker can never blank an age it cannot read (the
  // older `Number(x) || 0` turned an ISO attribute into 0 and blanked the row).
  function parseAgeMs(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    const numeric = Number(raw);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function createRowAgeTicker({
    root,
    format,
    now = Date.now,
    setTimeout: setTimer = globalThis.setTimeout,
    clearTimeout: clearTimer = globalThis.clearTimeout,
  } = {}) {
    const clock = typeof now === 'function' ? now : Date.now;
    const fmt = typeof format === 'function' ? format : (ms) => String(ms);
    let timer = null;

    function nodes() {
      if (!root || typeof root.querySelectorAll !== 'function') return [];
      return root.querySelectorAll('[data-age-ms]');
    }

    // Rewrites every age span's text and returns the next delay. Never writes innerHTML.
    function tick() {
      let soonest = Infinity;
      const anchor = clock();
      for (const node of nodes()) {
        const ageMs = parseAgeMs(node.getAttribute ? node.getAttribute('data-age-ms') : node.dataset?.ageMs);
        // An attribute this module cannot parse leaves the span's text UNCHANGED — the ticker
        // never blanks a span (and never contributes it to the cadence).
        if (ageMs === null) continue;
        const text = String(fmt(ageMs) == null ? '' : fmt(ageMs));
        if (node.textContent !== text) node.textContent = text;
        const age = Math.max(0, anchor - ageMs);
        if (age < soonest) soonest = age;
      }
      if (soonest < FRESH_AGE_MS) return SECOND_MS;
      // Aligned to the minute boundary: the next "Nm ago" step happens exactly on the minute.
      return MINUTE_MS - (anchor % MINUTE_MS);
    }

    function arm(delay) {
      timer = setTimer(() => {
        if (timer === null) return;
        timer = null;
        arm(tick());
      }, Math.max(0, Number(delay) || 0));
    }

    // Ticks at once, then chains. Idempotent: a second start() while armed is a no-op.
    function start() {
      if (timer !== null) return;
      arm(tick());
    }

    // On hidden: the chain stops (no timer, no traffic while the phone is not being looked at).
    function stop() {
      if (timer === null) return;
      clearTimer(timer);
      timer = null;
    }

    return { start, stop, tick };
  }

  return { createRowAgeTicker, parseAgeMs, SECOND_MS, MINUTE_MS, FRESH_AGE_MS };
});
