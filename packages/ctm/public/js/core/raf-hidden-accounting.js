'use strict';

// Report-only rAF accounting for a
// HIDDEN page.
//
// `scheduleTabNavigationRefresh` queues one `requestAnimationFrame` per tab
// render, so a hidden page (where frames are throttled to zero) can accumulate far more callbacks than
// it drains, and they all run in one long frame on wake. The wake-first-tick beacon can say the frame
// was long, but not how many callbacks the page had queued while hidden, nor from where.
//
// This module patches `win.requestAnimationFrame` for the lifetime of the page and counts calls made
// while `isHidden()` is true, attributing them to capture sites. It changes NO scheduling behaviour:
// the callback is handed to the original function UNCHANGED (not wrapped in a closure), so LoAF
// attribution still names the real call site, and the original's return value (the handle) is
// preserved.
//
// The sample is a RESERVOIR over the WHOLE hidden episode, not the first
// maxSampled calls. The first maxSampled hidden calls fill the reservoir; after that, hidden call
// number `i` (1-based) draws `j = floor(random() * i)` and replaces `reservoir[j]` when
// `j < maxSampled`. That is Vitter's Algorithm R (Vitter 1985, "Random Sampling with a Reservoir"),
// which makes every hidden call equally likely to be represented in a fixed-size sample regardless of
// WHEN it happened. The previous "attribute the first maxSampled calls" window closed within seconds of a
// long hide, so a storm that began later was
// never attributed even though sitesOverflow reported 0. The stack read happens ONLY on a
// replacement, so the number of stack reads stays ~maxSampled * (1 + ln(hiddenCalls / maxSampled))
// instead of hiddenCalls: the instrument cannot itself turn into the long task it exists to measure,
// and the distinct-site table reported by snapshot() stays bounded by maxSites (the surplus distinct
// sites are counted in sitesOverflow).
//
// The site string KEEPS its line number: normalizeLocation strips a query/hash/origin from the
// script PATH only, never from the `:line` suffix, so a cache-busted `.../x.js?v=<epoch>:5800` frame
// reports `/js/x.js:5800` rather than collapsing to `/js/x.js` (the defect, which made
// every versioned script look lineless while inline index.html frames kept theirs).
//
// Pure/injected like wake-first-tick.js: no DOM, no timers, no `document`; the host clock, the
// hidden predicate and the stack reader are all seams, so the whole behaviour is unit-testable.
(function initCtmRafHiddenAccounting(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CTMRafHiddenAccounting = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildCtmRafHiddenAccounting() {
  const DEFAULT_MAX_SITES = 24;
  const DEFAULT_MAX_SAMPLED = 2000;
  const MAX_SITE_CHARS = 80;
  // Every frame this module itself contributes to the stack, so the default reader can skip straight
  // to the first frame that is NOT ours. The marker is the module's own served path (a plain
  // basename match would also swallow a caller whose file shares the basename, e.g. this module's
  // own test file); a minified/bundled copy that keeps the path still filters correctly.
  const SELF_MARKER = 'core/raf-hidden-accounting.js';

  function nonNegativeInt(value, fallback) {
    return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
  }

  // "http://host:3456/js/app/tabbar.js?v=abc:1234" -> "/js/app/tabbar.js:1234". The `:line` suffix is
  // split off FIRST and re-attached last: the query/hash/origin are stripped from the PATH only, so a
  // cache-busted script URL keeps its line. Long sites are tail-truncated (never
  // head-truncated): the identifying part is the file name and line, and the origin/query only burns
  // the 80-char budget the server clamps to anyway.
  function normalizeLocation(location) {
    const raw = String(location || '');
    const lastColon = raw.lastIndexOf(':');
    const path = lastColon > 0 ? raw.slice(0, lastColon) : raw;
    const line = lastColon > 0 ? raw.slice(lastColon) : '';
    const withoutQuery = path.split('?')[0].split('#')[0];
    const withoutOrigin = withoutQuery.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/, '');
    const full = withoutOrigin + line;
    return full.length > MAX_SITE_CHARS ? full.slice(full.length - MAX_SITE_CHARS) : full;
  }

  function defaultReadStack() {
    return new Error().stack;
  }

  function readStackLocation(readStack) {
    try {
      const stack = readStack();
      if (typeof stack !== 'string' || !stack) return '';
      for (const rawLine of stack.split('\n')) {
        const line = rawLine.trim();
        if (!line || line === 'Error') continue;
        if (line.indexOf(SELF_MARKER) !== -1) continue; // this module's own frames
        // V8: "    at fn (/a/b.js:10:5)" / "    at /a/b.js:10:5"; SpiderMonkey: "fn@/a/b.js:10:5".
        const match = /([^\s()]+):(\d+):\d+\)?$/.exec(line) || /([^\s()]+):(\d+)\)?$/.exec(line);
        if (!match) continue;
        return normalizeLocation(`${match[1]}:${match[2]}`);
      }
      return '';
    } catch {
      return ''; // expected: a host that blocks Error.stack simply reports "no site", never throws
    }
  }

  function createRafHiddenAccounting(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const isHidden = typeof opts.isHidden === 'function' ? opts.isHidden : () => false;
    const readStack = typeof opts.readStack === 'function' ? opts.readStack : defaultReadStack;
    const captureSite =
      typeof opts.captureSite === 'function' ? opts.captureSite : () => readStackLocation(readStack);
    const random = typeof opts.random === 'function' ? opts.random : Math.random;
    const maxSites = nonNegativeInt(opts.maxSites, DEFAULT_MAX_SITES);
    const maxSampled = nonNegativeInt(opts.maxSampled, DEFAULT_MAX_SAMPLED);

    let calls = 0;
    let hiddenCalls = 0;
    // Algorithm R reservoir: up to maxSampled site strings, each hidden call equally likely to be in
    // it — the sample covers the WHOLE episode, not just its first maxSampled calls.
    let reservoir = [];
    let installed = false;

    function readSite() {
      try {
        const raw = captureSite();
        return typeof raw === 'string' ? raw.slice(0, MAX_SITE_CHARS) : String(raw || '').slice(0, MAX_SITE_CHARS);
      } catch {
        return ''; // expected: an injected stack reader that throws degrades to the unknown bucket
      }
    }

    function onCall() {
      calls += 1;
      let hidden = false;
      try {
        hidden = !!isHidden();
      } catch {
        hidden = false; // expected: a throwing predicate counts the call as "not hidden", never throws
      }
      if (!hidden) return;
      hiddenCalls += 1;
      if (reservoir.length < maxSampled) {
        reservoir.push(readSite());
        return;
      }
      if (maxSampled === 0) return; // no sample budget: count only, and do not even draw
      // Reservoir full: draw the replacement index before touching the stack, so the stack read
      // happens ONLY on an actual replacement (see the header: the cost stays ~logarithmic, not 1:1).
      let draw;
      try {
        draw = random();
      } catch {
        return; // expected: a broken RNG seam degrades to "no replacement", never throws
      }
      if (typeof draw !== 'number' || !Number.isFinite(draw)) return; // expected: same, non-number draw
      const j = Math.floor(draw * hiddenCalls);
      if (j >= 0 && j < maxSampled) reservoir[j] = readSite();
    }

    function install(win) {
      if (installed) return; // idempotent: a second install must not double-count
      if (!win || typeof win.requestAnimationFrame !== 'function') return;
      const original = win.requestAnimationFrame;
      win.requestAnimationFrame = function requestAnimationFrame(cb) {
        onCall();
        // `cb` is passed through UNCHANGED — wrapping it in a closure would move the LoAF
        // attribution off the real call site, which is the whole point of the exercise.
        return original.call(win, cb);
      };
      installed = true;
    }

    function beginEpisode() {
      calls = 0;
      hiddenCalls = 0;
      reservoir = [];
    }

    function snapshot() {
      const counts = new Map();
      for (const site of reservoir) counts.set(site, (counts.get(site) || 0) + 1);
      const ranked = Array.from(counts.entries())
        .sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      return {
        calls,
        hiddenCalls,
        // == min(hiddenCalls, maxSampled); the count is an estimate of the episode's mix, not a
        // per-site call count.
        sampled: reservoir.length,
        // Distinct sites the table has no room for ("distinct sites not shown").
        sitesOverflow: Math.max(0, ranked.length - maxSites),
        sites: ranked.slice(0, maxSites).map(([site, n]) => [site, n]),
      };
    }

    return { install, beginEpisode, snapshot };
  }

  return { createRafHiddenAccounting };
});
