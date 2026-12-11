// public/js/landing-chip-text.js
//
// ONE source for the landing chip's text, shared by the desktop dashboard (public/index.html) and
// the phone (public/m/app.js).
// It replaces the two byte-identical copies that used to live inside those two files: the
// "phone parity rule" they documented is now true by construction instead of by review, and both
// frozen clients shrink rather than grow.
//
// Nothing here is HTML: the callers escape, and the parts carry only numbers and closed-set state
// words. The three formatters are the moved originals — no rewriting — so the strings are unchanged:
//
//   landingDurationText(seconds) — non-finite/non-number → ''; minutes m = Math.round(seconds / 60);
//     m < 60 → `${m}m`; else `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`.
//     0 → '0m', 1400 → '23m', 31413 → '8h44m'.
//   landingQueueText(landing) — the ROW text, no time: in flight → '⇡gating'; finite position
//     → '⇡#p/t'; else non-empty state → '⇡state'; else ''.
//   landingTitleText(landing) — the tooltip/aria text: '' exactly when landingQueueText is ''.
'use strict';

(function () {
  function landingDurationText(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return '';
    const minutes = Math.round(seconds / 60);
    return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`;
  }
  // The ROW text: the place in line, never a duration. The time lives in the tooltip, because a
  // single number was not honest about a queue whose trains pass or fail within an order of magnitude.
  function landingQueueText(landing) {
    if (!landing || typeof landing !== 'object') return '';
    const state = typeof landing.state === 'string' ? landing.state.trim() : '';
    if (state === 'in_progress' || state === 'gating') return '⇡gating';
    if (typeof landing.position === 'number' && Number.isFinite(landing.position)) {
      const total = Number.isFinite(Number(landing.total)) ? Number(landing.total) : 0;
      return `⇡#${landing.position}/${total}`;
    }
    return state ? `⇡${state}` : '';
  }
  // The tooltip/aria text: what the row cannot say — which job, how many trains ahead, and the p50–p90
  // range the server measured (the en dash is U+2013). '' exactly when landingQueueText is '', so the
  // two formatters can never disagree about whether there is anything to show.
  function landingTitleText(landing) {
    if (!landingQueueText(landing)) return '';
    const state = typeof landing.state === 'string' ? landing.state.trim() : '';
    const eta = landingDurationText(landing.eta_s);
    const p90 = landingDurationText(landing.eta_p90_s);
    const range = eta ? `${eta}${p90 && p90 !== eta ? `–${p90}` : ''}` : '';
    if (state === 'in_progress' || state === 'gating') return `landing queue: gating now${range ? ` · about ${range} left` : ''}`;
    if (typeof landing.position === 'number' && Number.isFinite(landing.position)) {
      const total = Number.isFinite(Number(landing.total)) ? Number(landing.total) : 0;
      const ahead = Number.isInteger(landing.trainsAhead) ? ` · ${landing.trainsAhead} train${landing.trainsAhead === 1 ? '' : 's'} ahead` : '';
      return `landing queue: job ${landing.position} of ${total}${ahead}${range ? ` · about ${range}` : ''}`;
    }
    return `landing queue: ${state}`;
  }

  const api = Object.freeze({
    durationText: landingDurationText,
    queueText: landingQueueText,
    titleText: landingTitleText,
  });
  // A classic <script>: `window` in the browser (=== globalThis), and the context global under a
  // bare vm context (node tests). `module.exports` (the same object) is how node tests require it.
  const root = typeof window !== 'undefined' ? window : globalThis;
  root.CTMLandingChipText = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})();
