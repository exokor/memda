//@provides: awayBannerFromMachines, renderAwayBanner, startAwayBanner
// The
// sessions sidebar's away banner: a hub whose pool uplink to its coordinator is LINKED, with no
// member reachable on the local network, says so and links the coordinator's public origin.
//
// The Machines page already renders that fact as a fleet state — but it polls /api/machines only
// while its own panel is visible, so closing the page hides "you're away from your machines". This
// module is the sidebar's own always-on reader of the SAME payload (GET /api/machines, which carries
// the server-computed `selfHub.uplink`), one request per minute at most.
//
// The away DECISION is NOT re-implemented here. `machinesVmAwayStatus` (public/js/machines-view-model.js)
// stays its ONE owner; it is private to that file, whose export surface is the
// MACHINES_VIEW_MODEL object, and `machinesFleetStatus` consults it FIRST (line ~407), so the exported
// status IS the away fact whenever it applies. This module only adapts a raw
// /api/machines body into the facts that decision reads and paints the result. The http(s)-only link
// filter (`machinesVmFleetLink`) is that module's too — the href here is whatever it decided.
//
// Dual browser/node, exactly like public/js/core/recent-machine-source.js: browser globals plus
// `module.exports` for tests. Loaded by public/index.html on recent-machine-source.js's own line,
// after machines-view-model.js. It renders no HTML from server text (textContent only) and never
// throws: a failed read keeps the banner that is already on screen.
//
// The chain
// reads `/api/owner-presence` TOO — its own fetch, on its own poll, beside the /api/machines read it
// already made (that route is untouched). The presence body is handed to the SAME view model call as
// `ownerPresence`, so the away sentence can name the host the owner is actually on; the read is
// fire-and-forget, so the banner is never late for it, and a failed or absent read (an older server,
// no route) leaves `ownerPresence` null and the sentence exactly as it was — presence is advisory,
// never a second rule.

// One request per minute while the payload carries an armed uplink; one per ten minutes otherwise, so
// a hub with no pool — or with the uplink stopped — pays almost nothing for a banner it never shows.
const AWAY_POLL_MS = 60 * 1000;
const AWAY_IDLE_POLL_MS = 600 * 1000;
// The first read happens soon after load (the sidebar should not wait a minute to be honest), and
// every later delay is decided by the body the previous read returned.
const AWAY_FIRST_TICK_MS = 5 * 1000;
const AWAY_BANNER_ID = 'sidebar-away-banner';

/** The Machines view model: the page global (classic script), or the module under Node. */
let awayViewModelCache = null;
function awayViewModel() {
  if (awayViewModelCache) return awayViewModelCache;
  const root = typeof globalThis !== 'undefined' ? globalThis : null;
  if (root && root.MACHINES_VIEW_MODEL) {
    awayViewModelCache = root.MACHINES_VIEW_MODEL;
    return awayViewModelCache;
  }
  if (typeof module === 'object' && module.exports && typeof require === 'function') {
    try {
      awayViewModelCache = require('../machines-view-model.js');
    } catch (error) {
      awayViewModelCache = null; /* expected: a bare harness without the view model — no banner, never a throw */
    }
  }
  return awayViewModelCache;
}

/** The page's shared dismiss store (`window.CtmNoticeDismiss`, or its module under Node); null in a bare harness. */
let awayDismissCache = null;
function awayDismiss() {
  if (awayDismissCache) return awayDismissCache;
  const root = typeof globalThis !== 'undefined' ? globalThis : null;
  if (root && root.CtmNoticeDismiss) {
    awayDismissCache = root.CtmNoticeDismiss;
    return awayDismissCache;
  }
  if (typeof module === 'object' && module.exports && typeof require === 'function') {
    try {
      awayDismissCache = require('./notice-dismiss.js');
    } catch (error) {
      awayDismissCache = null; /* expected: a bare harness without the dismiss store — no ×, never a throw */
    }
  }
  return awayDismissCache;
}

/** The cadence a /api/machines body implies: 60 s while its uplink is armed, 10 min otherwise. */
function awayPollMsFor(body) {
  const selfHub = body && typeof body === 'object' && body.selfHub && typeof body.selfHub === 'object' ? body.selfHub : null;
  const uplink = selfHub && selfHub.uplink && typeof selfHub.uplink === 'object' ? selfHub.uplink : null;
  const state = uplink ? String(uplink.state || '') : '';
  return state && state !== 'off' ? AWAY_POLL_MS : AWAY_IDLE_POLL_MS;
}

/**
 * the sidebar banner a `/api/machines` body implies — `{ sentence, href }`, or null when
 * this Mac is not away (or the payload says nothing). The facts object is built through the view
 * model's own exported adapter (`machinesFleetFacts`), so the sidebar and the Machines page can never
 * drift; `now` is injected (itself reads no clock).
 *
 * @param {object} body  a GET /api/machines body: `{ machines, selfHub }` (the two keys the view model reads)
 * @param {number} [now] epoch ms, for the facts that need one
 * @param {object} [presence] a GET /api/owner-presence body, or null/absent — the view
 *   model then keeps today's reachability-derived sentence (presence is advisory, never a gate)
 * @returns {{sentence: string, href: string}|null}
 */
function awayBannerFromMachines(body, now, presence) {
  const vm = awayViewModel();
  const payload = body && typeof body === 'object' ? body : null;
  if (!vm || !payload || typeof vm.machinesFleetStatus !== 'function') return null;
  const state = typeof vm.machinesFleetFacts === 'function'
    ? vm.machinesFleetFacts({
      machines: payload.machines, selfHub: payload.selfHub, pool: payload.pool,
      ownerPresence: presence && typeof presence === 'object' ? presence : null,
    }, Number(now) || 0)
    : { rows: payload.machines, selfHub: payload.selfHub };
  let fleet = null;
  try {
    fleet = vm.machinesFleetStatus(state);
  } catch (error) {
    fleet = null; /* expected: an unreadable payload is "no banner", never a broken sidebar */
  }
  const sentence = fleet && fleet.state === 'FS-9' && typeof fleet.sentence === 'string' ? fleet.sentence : '';
  if (!sentence) return null;
  return { sentence: sentence, href: fleet.link && typeof fleet.link.href === 'string' ? fleet.link.href : '' };
}

/** The lazily created `<div id="sidebar-away-banner">`, just ABOVE the Recent search row. */
function awayBannerElement(doc) {
  const search = typeof doc.getElementById === 'function' ? doc.getElementById('recent-search') : null;
  // #recent-search sits in a flex row (.search-row), so the row — not the input — is what a new line
  // is inserted against. (The fleet notices moved out of this row entirely: they render INSIDE
  // the header row's own #recent-fleet-info span, next to Clean Empty — never beside the search box.)
  const anchor = search && typeof search.closest === 'function' ? (search.closest('.search-row') || search) : search;
  if (!anchor || !anchor.parentNode || typeof doc.createElement !== 'function') return null;
  const el = doc.createElement('div');
  el.id = AWAY_BANNER_ID;
  el.className = 'sidebar-away-banner';
  el.setAttribute('role', 'status');
  el.style.cssText = 'font-size:11px;padding:2px 8px;color:var(--fg-dim);';
  anchor.parentNode.insertBefore(el, anchor);
  return el;
}

/**
 * the ONE owner of `#sidebar-away-banner`. The sentence is written with `textContent` only
 * (the coordinator's name comes from the server), the link is an `<a href target="_blank"
 * rel="noopener">Open</a>`, and a null banner hides and clears the element. A no-op without a DOM.
 *
 * @param {{sentence: string, href: string}|null} banner
 * @param {object} [doc] the document to render into (the page's own, or a test double)
 */
function renderAwayBanner(banner, doc) {
  const d = doc || (typeof document !== 'undefined' ? document : null);
  if (!d || typeof d.getElementById !== 'function') return;
  const sentence = banner && typeof banner.sentence === 'string' ? banner.sentence : '';
  const href = banner && banner.href ? String(banner.href) : '';
  let el = d.getElementById(AWAY_BANNER_ID);
  if (!el) {
    if (!sentence) return; // nothing to say and nothing on screen: never create the element
    el = awayBannerElement(d);
    if (!el) return;
  }
  el.textContent = ''; // the previous sentence AND its link never survive a re-render
  if (!sentence) {
    el.hidden = true;
    return;
  }
  // A warning/nag is dismissible through the shared store: the key is the sentence itself, so a
  // CHANGED condition (a different coordinator, a different reachability reason) re-shows the line.
  const dismiss = awayDismiss();
  if (dismiss && typeof dismiss.isDismissed === 'function' && dismiss.isDismissed(AWAY_BANNER_ID, sentence)) {
    el.hidden = true;
    return;
  }
  const label = d.createElement('span');
  label.className = 'away-banner-sentence';
  label.textContent = sentence;
  el.appendChild(label);
  if (href) {
    const link = d.createElement('a');
    link.setAttribute('href', href);
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener');
    link.style.cssText = 'margin-left:6px;';
    link.textContent = 'Open'; // never the URL as its own label
    el.appendChild(link);
  }
  // The × routes through the ONE shared store (public/js/core/notice-dismiss.js). A bare harness with
  // no document leaves the line without its ×, exactly as before.
  if (dismiss && typeof dismiss.closeButton === 'function') {
    try {
      const close = dismiss.closeButton({ id: AWAY_BANNER_ID, key: sentence, label: sentence, onDismiss: () => { el.hidden = true; } });
      if (close) { if (close.style) close.style.marginLeft = 'auto'; el.appendChild(close); }
    } catch { /* expected: no document in a bare harness — the line still renders, just without its × */ }
  }
  el.hidden = false;
}

/**
 * the sidebar's own reader of `/api/machines` — a self-rescheduling `setTimeout` chain (no
 * `setInterval`, no overlap: the next delay is only scheduled when the previous read has settled). A
 * hidden document skips the read and just reschedules. Every failure (a rejected fetch, a non-2xx, an
 * unreadable body) keeps the banner already on screen and never throws out of the chain.
 *
 * @param {object} [options]
 * @param {Function} [options.fetchImpl]      injected fetch
 * @param {object}   [options.doc]            the document whose visibilityState gates the read
 * @param {string|Function} [options.token]  the session token (or a function read on every request)
 * @param {Function} [options.setTimeoutFn]   injected scheduler
 * @param {Function} [options.clearTimeoutFn] injected cancel
 * @param {Function} [options.now]            injected clock, handed to the away decision
 * @returns {{stop: Function}} the caller's ONE control: stop() clears the pending timer
 */
function startAwayBanner(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const doc = opts.doc || (typeof document !== 'undefined' ? document : null);
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : (typeof fetch === 'function' ? fetch : null);
  const setTimeoutFn = typeof opts.setTimeoutFn === 'function'
    ? opts.setTimeoutFn
    : (typeof setTimeout === 'function' ? setTimeout : null);
  const clearTimeoutFn = typeof opts.clearTimeoutFn === 'function'
    ? opts.clearTimeoutFn
    : (typeof clearTimeout === 'function' ? clearTimeout : null);
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  // The page's own auth gate.
  // While the desktop page knows this browser is unpaired (the pairing
  // banner is up), an authenticated /api/machines read must not happen, so the chain pauses — and
  // resumes on the page's normal path when the gate flips back (a callback, never a timer of its
  // own). Absent a gate (a bare node harness, the phone page) `blocked()` is always false and
  // nothing changes. `authGate: null` opts out explicitly.
  const authGate = opts.authGate === null ? null
    : (opts.authGate || (typeof globalThis !== 'undefined' ? globalThis.CtmDesktopAuthGate : null) || null);
  // The token may be a function: the page's session token can arrive after this module starts.
  const tokenNow = () => {
    const raw = typeof opts.token === 'function' ? opts.token() : opts.token;
    return encodeURIComponent(raw == null ? '' : String(raw));
  };
  const urlNow = () => '/api/machines?token=' + tokenNow();
  // The presence read is a SECOND route the same poll asks, never a change to the
  // /api/machines read above (its own new key in the facts object is the whole contract).
  const presenceUrlNow = () => '/api/owner-presence?token=' + tokenNow();
  let timer = null;
  let stopped = false;
  let cadence = AWAY_IDLE_POLL_MS; // until a body says the uplink is up
  let presence = null;             // the latest /api/owner-presence body; null = unknown -> today's rule
  let lastBody = null;             // the latest /api/machines body, so a late presence read can re-render

  function schedule(delay) {
    if (stopped || !setTimeoutFn) return;
    timer = setTimeoutFn(tick, delay);
  }

  // True only while the page knows this browser is unpaired.
  function blocked() {
    return Boolean(authGate && authGate.unpaired);
  }

  // Pause the chain with no timer of its own — restart on the gate's own paired callback.
  function pauseUntilPaired() {
    if (authGate && typeof authGate.whenPaired === 'function') {
      authGate.whenPaired(() => { if (!stopped) schedule(AWAY_FIRST_TICK_MS); });
    }
  }

  function visible() {
    // No document to consult (a bare harness) is not "hidden": the read is the caller's whole point.
    return !doc || !doc.visibilityState || doc.visibilityState === 'visible';
  }

  /**
   * One `/api/owner-presence` read, started by the tick and never awaited by it.
   * Every failure — a rejected fetch, a non-2xx (an older server with no route), an unreadable body —
   * leaves the LAST known presence in place and never throws out of the chain; a late arrival re-renders
   * the sentence the machines body already implied, so the poll's own timing is unchanged either way.
   */
  function readPresence() {
    let request;
    try {
      request = Promise.resolve(fetchImpl(presenceUrlNow()));
    } catch (error) {
      // HANDLE: a throwing fetch seam is the same failure as a rejected one — the last presence stands.
      request = Promise.reject(error);
    }
    request
      .then((res) => {
        const status = Number(res && res.status);
        if (!(status >= 200 && status < 300) || !res || typeof res.json !== 'function') return null;
        return res.json().then((body) => body, () => null);
      })
      .then((body) => {
        if (stopped) return;
        presence = body && typeof body === 'object' ? body : null;
        if (lastBody) renderAwayBanner(awayBannerFromMachines(lastBody, now(), presence), doc);
      })
      .catch(() => {
        /* expected: an absent or failed presence read is "unknown" — the sentence keeps today's rule */
      });
  }

  function tick() {
    timer = null;
    if (stopped) return;
    if (blocked()) { pauseUntilPaired(); return; } // unpaired: fetch nothing, schedule nothing
    if (!visible() || !fetchImpl) {
      schedule(cadence);
      return;
    }
    readPresence(); // fire-and-forget, so the banner is never late for it
    let request;
    try {
      request = Promise.resolve(fetchImpl(urlNow()));
    } catch (error) {
      // HANDLE: a throwing fetch seam is the same failure as a rejected one — the last banner stays.
      request = Promise.reject(error);
    }
    request
      .then((res) => {
        const status = Number(res && res.status);
        if (!(status >= 200 && status < 300) || !res || typeof res.json !== 'function') return null;
        return res.json().then((body) => body, () => null);
      })
      .then((body) => {
        if (stopped) return;
        if (body && typeof body === 'object') {
          lastBody = body;
          cadence = awayPollMsFor(body);
          // The presence read so far (null on the first tick, or after a failed one) rides along.
          renderAwayBanner(awayBannerFromMachines(body, now(), presence), doc);
        }
      })
      .catch(() => {
        /* expected: any failed read — transport, non-2xx, unreadable body — keeps the banner already
           on screen; the chain only decides when to read again */
      })
      .then(() => {
        if (!stopped) schedule(cadence);
      });
  }

  function stop() {
    stopped = true;
    if (timer !== null && clearTimeoutFn) clearTimeoutFn(timer);
    timer = null;
  }

  // An already-unpaired page schedules nothing at all — zero reads until pairing.
  if (blocked()) pauseUntilPaired(); else schedule(AWAY_FIRST_TICK_MS);
  return { stop };
}

// ── browser auto-start ──────────────────────────────────────────────────────────────────────────
// One banner per page. The token is read the way public/js/core/session-commands.js
// loadNewSessionMachines reads it (`const state` in index.html's inline script is a global lexical
// binding, not a window property, so it is reached by name and guarded).
let awayBannerController = null;
function awayBannerAutoStart() {
  if (awayBannerController) return awayBannerController;
  awayBannerController = startAwayBanner({ token: () => (typeof state !== 'undefined' && state && state.token) || '' });
  return awayBannerController;
}

if (typeof window !== 'undefined' && window && typeof document !== 'undefined' && document) {
  if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', function () { awayBannerAutoStart(); }, { once: true });
  } else {
    awayBannerAutoStart();
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    awayBannerFromMachines, renderAwayBanner, startAwayBanner, awayPollMsFor, awayBannerAutoStart,
    AWAY_POLL_MS, AWAY_IDLE_POLL_MS, AWAY_FIRST_TICK_MS, AWAY_BANNER_ID,
  };
}
