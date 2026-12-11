'use strict';

//
// The incident: the tab was hidden for hours, the user returned, and the FIRST sweep
// tick ran for tens of seconds on the main thread. The only evidence that survived was
// `[mainloop-diag] client-loaf-burst op=runTick` — one number naming the entry point
// and nothing about which observer inside the tick was responsible, how much of the frame was
// blocking vs paused, or what the tab's heap looked like before/after.
//
// This module is the consumer of CTMSweepRegistry's `onTick` payload (public/js/core/
// sweep-registry.js). One reporter instance lives on `window.__ctmWakeFirstTick`; it is armed
// by visibilitychange:hidden and fired by the first `runTick({ firstAfterVisible: true })` the
// visible branch issues. It samples tab memory before and after, and after a short settle
// window (the LoAF entry for a long frame is only delivered once the frame has finished
// processing) it matches the tick window against the LoAF ring and sends exactly one
// `client-diag` / `wake-first-tick` row.
//
// Pure/injected like sweep-registry.js: no DOM, no timers, no performance reads except through
// the injected seams, so the whole behaviour is unit-testable with a fake clock.
(function initCtmWakeFirstTick(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CTMWakeFirstTick = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildCtmWakeFirstTick() {
  const DEFAULT_SETTLE_MS = 1500;
  const MAX_SCRIPTS = 10;

  function finite(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function nonNegativeInt(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  function readPerformanceMemory() {
    try {
      const memory = typeof performance === 'object' && performance ? performance.memory : null;
      if (!memory) return null;
      const used = Number(memory.usedJSHeapSize);
      const total = Number(memory.totalJSHeapSize);
      if (!Number.isFinite(used) || !Number.isFinite(total)) return null;
      return { used, total };
    } catch {
      return null; // expected: performance.memory is Chromium-only and may be blocked by policy
    }
  }

  function readLoafEntries() {
    try {
      if (typeof performance !== 'object' || !performance) return [];
      if (typeof performance.getEntriesByType !== 'function') return [];
      return performance.getEntriesByType('long-animation-frame');
    } catch {
      return []; // expected: a host without the LoAF entry type has no entries, not an error
    }
  }

  // Same entry shape the burst tracker emits (public/js/client-health-core.js) so the server-side
  // sanitizer (lib/kernel/diag-log.js sanitizeLoafBurstEntries) is a no-op on a well-formed row.
  function mapScript(script) {
    const s = script && typeof script === 'object' ? script : {};
    return {
      fn: String(s.fn || s.sourceFunctionName || '').slice(0, 80),
      src: String(s.src || s.source || s.sourceURL || s.name || '').slice(0, 160),
      dur: Math.round(Math.max(0, finite(s.dur, finite(s.duration, 0)))),
      forcedLayoutMs: Math.round(Math.max(0, finite(s.forcedLayoutMs, finite(s.forcedStyleAndLayoutDuration, 0)))),
      invoker: String(s.invoker || '').slice(0, 80),
      invokerType: String(s.invokerType || '').slice(0, 24),
      // Raw LoAF script entries name this `sourceCharPosition`; client-health-main.js already
      // normalizes it to charPos before the burst tracker sees it, so accept both.
      charPos: Number.isSafeInteger(s.charPos)
        ? s.charPos
        : (Number.isSafeInteger(s.sourceCharPosition) ? s.sourceCharPosition : -1),
    };
  }

  // True totals over an UNCAPPED script list: the count, the summed finite duration, and the
  // largest group of scripts sharing (sourceURL||name, sourceCharPosition). Scripts with no usable
  // position (< 0, non-integer) are counted in count/sum but never grouped, since an unknown offset is
  // not evidence of repetition.
  function loafScriptTotals(rawScripts) {
    const list = Array.isArray(rawScripts) ? rawScripts : [];
    const groups = new Map();
    let sumMs = 0;
    for (const script of list) {
      const s = script && typeof script === 'object' ? script : {};
      const scriptDuration = Number(s.duration);
      if (Number.isFinite(scriptDuration)) sumMs += Math.max(0, scriptDuration);
      const position = Number(s.sourceCharPosition);
      if (!Number.isSafeInteger(position) || position < 0) continue;
      const key = `${String(s.sourceURL || s.name || '')}@${position}`;
      groups.set(key, (groups.get(key) || 0) + 1);
    }
    let dominantRepeat = 0;
    for (const size of groups.values()) {
      if (size > dominantRepeat) dominantRepeat = size;
    }
    return { count: list.length, sumMs: Math.round(sumMs), dominantRepeat };
  }

  function mapLoafEntry(entry) {
    const e = entry && typeof entry === 'object' ? entry : {};
    const rawScripts = Array.isArray(e.scripts) ? e.scripts : [];
    const scripts = rawScripts.slice(0, MAX_SCRIPTS);
    const dominant = scripts.length ? scripts[0] : null;
    const duration = Math.max(0, finite(e.duration, 0));
    // `scripts` stays capped at
    // MAX_SCRIPTS, so the row alone cannot say how many scripts the frame really ran. These three are
    // computed over the RAW list: the true count/sum, plus the size of the largest group of scripts
    // sharing (sourceURL||name, sourceCharPosition) — the "the same callback was queued N times"
    // signal the tab-bar rAF backlog produced (one callback, ~1,000+ queued frames).
    const totals = loafScriptTotals(rawScripts);
    return {
      fn: String((dominant && (dominant.fn || dominant.sourceFunctionName)) || '').slice(0, 80),
      src: String((dominant && (dominant.src || dominant.source || dominant.sourceURL || dominant.name)) || '').slice(0, 160),
      dur: Math.round(duration),
      forcedLayoutMs: Math.round(Math.max(0, finite(dominant && dominant.forcedStyleAndLayoutDuration, 0))),
      pauseMs: Math.round(Math.max(0, finite(e.pauseDuration, 0))),
      blockingMs: Math.round(Math.max(0, finite(e.blockingDuration, 0))),
      frameDurMs: Math.round(duration),
      renderStartMs: Math.round(Math.max(0, finite(e.renderStart, 0))),
      invoker: String((dominant && dominant.invoker) || '').slice(0, 80),
      invokerType: String((dominant && dominant.invokerType) || '').slice(0, 24),
      charPos: Number.isSafeInteger(dominant && dominant.charPos) ? dominant.charPos : -1,
      scriptsAllCount: totals.count,
      scriptsAllSumMs: totals.sumMs,
      dominantRepeat: totals.dominantRepeat,
      styleLayoutStartMs: Math.round(Math.max(0, finite(e.styleAndLayoutStart, 0))),
      scripts: scripts.map(mapScript),
    };
  }

  // Largest LoAF entry whose [startTime, startTime + duration] overlaps the tick window.
  function findOverlappingLoaf(entries, startedAtPerf, endedAtPerf) {
    if (!Number.isFinite(startedAtPerf) || !Number.isFinite(endedAtPerf)) return null;
    const list = Array.isArray(entries) ? entries : [];
    let best = null;
    let bestDuration = -1;
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const start = Number(entry.startTime);
      const duration = Number(entry.duration);
      if (!Number.isFinite(start) || !Number.isFinite(duration)) continue;
      if (start > endedAtPerf || start + duration < startedAtPerf) continue;
      if (duration > bestDuration) {
        bestDuration = duration;
        best = entry;
      }
    }
    return best ? mapLoafEntry(best) : null;
  }

  function createWakeFirstTickReporter(options = {}) {
    const opts = options || {};
    const send = typeof opts.send === 'function' ? opts.send : () => {};
    const getActiveSessionId = typeof opts.getActiveSessionId === 'function' ? opts.getActiveSessionId : () => '';
    const getMemory = typeof opts.getMemory === 'function' ? opts.getMemory : readPerformanceMemory;
    const getLoafEntries = typeof opts.getLoafEntries === 'function' ? opts.getLoafEntries : readLoafEntries;
    const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const perfNow = typeof opts.perfNow === 'function'
      ? opts.perfNow
      : () => (typeof performance === 'object' && performance && typeof performance.now === 'function'
        ? performance.now()
        : Date.now());
    const setTimeoutFn = typeof opts.setTimeoutFn === 'function'
      ? opts.setTimeoutFn
      : (fn, ms) => setTimeout(fn, ms);
    const liveTerminalCount = typeof opts.liveTerminalCount === 'function' ? opts.liveTerminalCount : () => 0;
    const demotedTerminalCount = typeof opts.demotedTerminalCount === 'function' ? opts.demotedTerminalCount : () => 0;
    // The hidden-episode backlog
    // evidence — this call site's request/frame counters and the page-wide hidden rAF accounting.
    // Both are OPTIONAL: an absent seam, a throwing seam or a non-object reading omits the key
    // entirely, so an existing row keeps its exact shape.
    const getTabNavStats = typeof opts.getTabNavStats === 'function' ? opts.getTabNavStats : () => null;
    const getRafHidden = typeof opts.getRafHidden === 'function' ? opts.getRafHidden : () => null;
    // onVisible schedules exactly one
    // animation frame so the timeline can separate the visibilitychange handler from the first
    // paint the page actually ran. Same injected seam as every other side effect here.
    // Call through globalThis (not a bare identifier) so the receiver is the global object even
    // under this file's 'use strict' — rAF's this is not optional in every engine.
    const requestAnimationFrameFn = typeof opts.requestAnimationFrame === 'function'
      ? opts.requestAnimationFrame
      : (typeof globalThis === 'object' && globalThis && typeof globalThis.requestAnimationFrame === 'function'
        ? (callback) => globalThis.requestAnimationFrame(callback)
        : null);
    const settleMs = Math.max(0, finite(opts.settleMs, DEFAULT_SETTLE_MS));

    let hiddenAt = 0;
    let visibleAt = 0;
    let hiddenForMs = 0;
    let awaitingFirstTick = false;
    let memBefore = null;
    // Timeline (all epoch ms from the injected now()). Every field is reset by onHidden so a
    // row only ever describes the episode that just ended.
    let resumeAt = 0;
    let visibleObservedAt = 0;
    let firstRafAt = 0;
    let firstWsMessageAt = 0;
    let lastWsMessageAtVisible = 0;

    // A seam reading is kept only when it is a plain object; anything else (null from an absent
    // seam, a throwing seam, a string) simply omits the key, so a legacy row is unchanged.
    function optionalSeamObject(seam) {
      let value;
      try {
        value = seam();
      } catch {
        return null; // expected: a diagnostic seam that throws must never cost the beacon row itself
      }
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    }

    function sampleMemory() {
      let sampled;
      try {
        sampled = getMemory();
      } catch {
        return null; // expected: an injected sampler that throws degrades to "no memory sample"
      }
      if (!sampled || typeof sampled !== 'object') return null;
      if (!Number.isFinite(Number(sampled.used)) || !Number.isFinite(Number(sampled.total))) return null;
      return { used: Number(sampled.used), total: Number(sampled.total) };
    }

    function onHidden(atMs) {
      hiddenAt = Number.isFinite(Number(atMs)) ? Number(atMs) : now();
      // A new hidden episode starts a new timeline. visibleAt is left alone (sinceVisibleMs
      // keeps its meaning); noteWsMessage treats a visibleAt older than hiddenAt as "not yet visible".
      resumeAt = 0;
      visibleObservedAt = 0;
      firstRafAt = 0;
      firstWsMessageAt = 0;
      lastWsMessageAtVisible = 0;
    }

    function onVisible(atMs) {
      const at = Number.isFinite(Number(atMs)) ? Number(atMs) : now();
      visibleAt = at;
      // 0 when there was no recorded hidden transition (the tab may have been visible all along).
      hiddenForMs = hiddenAt > 0 ? Math.max(0, at - hiddenAt) : 0;
      memBefore = sampleMemory();
      awaitingFirstTick = true;
      if (requestAnimationFrameFn) {
        requestAnimationFrameFn(() => {
          if (firstRafAt === 0) firstRafAt = now();
        });
      }
    }

    // Page Lifecycle 'resume' fires after a frozen page thaws, before/around the
    // visibilitychange handler — the delta from display-on is the quantity of interest.
    function onResume(atMs) {
      if (hiddenAt <= 0) return;
      resumeAt = Number.isFinite(Number(atMs)) ? Number(atMs) : now();
    }

    // The heartbeat/sampler tick that first observed visibilityState === 'visible' after the
    // hide — the polling sampler's view of the wake, distinct from the event handler's.
    function noteVisibilitySample(visibilityState, atMs) {
      const at = Number(atMs);
      if (hiddenAt <= 0 || visibleObservedAt !== 0) return;
      if (visibilityState !== 'visible' || !Number.isFinite(at) || at < hiddenAt) return;
      visibleObservedAt = at;
    }

    // Every ws.onmessage, so the row can say whether the socket resumed before or after the
    // visibility handler ran (lastWsMessageAtVisible = last one while still hidden;
    // firstWsMessageAt = the first one at/after the handler).
    function noteWsMessage(atMs) {
      if (hiddenAt <= 0) return;
      const at = Number(atMs);
      if (!Number.isFinite(at)) return;
      if (visibleAt < hiddenAt || at < visibleAt) {
        if (at >= hiddenAt) lastWsMessageAtVisible = at;
        return;
      }
      if (firstWsMessageAt === 0) firstWsMessageAt = at;
    }

    function handleTick(payload) {
      if (!awaitingFirstTick) return;
      if (!payload || payload.firstAfterVisible !== true) return;
      awaitingFirstTick = false;

      const startedAtPerf = Number(payload.startedAtPerf);
      const endedAtPerf = Number(payload.endedAtPerf);
      const observers = Array.isArray(payload.observers) ? payload.observers : [];
      const rows = observers.map((observer) => ({
        name: String((observer && observer.name) || '').slice(0, 64),
        ms: Math.round(Math.max(0, finite(observer && observer.ms, 0))),
      }));
      // Sum the RAW per-observer ms first, then round once — rounding each row first would drift
      // by a millisecond and make the total disagree with the true tick cost.
      const tickMs = Math.round(
        observers.reduce((sum, observer) => sum + Math.max(0, finite(observer && observer.ms, 0)), 0),
      );
      const memAfter = sampleMemory();
      const sessionId = getActiveSessionId();

      setTimeoutFn(() => {
        const loaf = findOverlappingLoaf(getLoafEntries(), startedAtPerf, endedAtPerf);
        // The two optional backlog seams, read HERE so they describe the episode that just
        // ended. Each is omitted (never nulled) when absent/throwing/non-object.
        const tabNav = optionalSeamObject(getTabNavStats);
        const rafHidden = optionalSeamObject(getRafHidden);
        try {
          send({
            type: 'client-diag',
            id: sessionId,
            event: 'wake-first-tick',
            details: {
              hiddenForMs: nonNegativeInt(hiddenForMs),
              tickMs,
              observers: rows,
              loaf,
              memBefore,
              memAfter,
              liveTerminals: nonNegativeInt(liveTerminalCount()),
              demotedTerminals: nonNegativeInt(demotedTerminalCount()),
              // Wake timeline. Read HERE, inside the settle callback, so a first rAF or a
              // first ws message that arrived during the 1,500ms window is included.
              timeline: {
                hiddenAt: nonNegativeInt(hiddenAt),
                resumeAt: nonNegativeInt(resumeAt),
                visibleObservedAt: nonNegativeInt(visibleObservedAt),
                visibleHandlerAt: nonNegativeInt(visibleAt),
                firstRafAt: nonNegativeInt(firstRafAt),
                firstWsMessageAt: nonNegativeInt(firstWsMessageAt),
                lastWsMessageAtVisible: nonNegativeInt(lastWsMessageAtVisible),
                sentAt: nonNegativeInt(now()),
              },
              // Hidden-episode backlog evidence. Both keys are ADDITIVE and appear only
              // when their seam produced a plain object, so a legacy row keeps its exact shape.
              ...(tabNav ? { tabNav } : {}),
              ...(rafHidden ? { rafHidden } : {}),
            },
          });
        } catch {
          /* expected: a beacon send failure must never affect the wake path itself */
        }
      }, settleMs);
    }

    function sinceVisibleMs() {
      if (!visibleAt) return -1;
      return Math.max(0, now() - visibleAt);
    }

    return { onHidden, onVisible, onResume, noteVisibilitySample, noteWsMessage, handleTick, sinceVisibleMs };
  }

  return { createWakeFirstTickReporter };
});
