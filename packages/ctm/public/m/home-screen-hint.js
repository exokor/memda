//@provides: PhoneHomeScreenHint
//
// A page cannot hide Safari's address and tab bars: they own ~98 px of a 390 px landscape
// height. The one CTM-only way to read /m/ with NO Safari UI is the Home Screen web app, whose manifest
// and meta tags already ship. This module adds the missing piece: a small,
// one-time, dismissible hint that teaches the install. It shows ONLY in iOS Safari, ONLY when the page
// is NOT already running as a standalone (Home Screen) app, and never again once dismissed.
//
// The hint's ELEMENT is a direct child of #detail-view in public/m/index.html; landscape.css places it
// in the compact-landscape panel's 1fr SPACER row (just above the screen strip and the composer) and
// keeps it `display: none` everywhere else, so this module never touches layout — it only clears
// `hidden` when the pure `shouldShow(env)` says so and sets it back on "Got it".
//
// Dual-mode exactly like public/m/show-less-dock.js / scroll-nav.js: a browser global
// (`window.PhoneHomeScreenHint`) for the phone shell and `module.exports` for a node unit test; the pure
// `shouldShow(env)` is exported for the render spec. No build step, no `setTimeout`/`setInterval`.

(function attachPhoneHomeScreenHint(root) {
  'use strict';

  // The single localStorage key. `'1'` means dismissed. Every access is best-effort (below).
  const STORAGE_KEY = 'ctm.m.homeScreenHint.dismissed';
  const ELEMENT_ID = 'phone-home-screen-hint';
  const BUTTON_ID = 'phone-home-screen-hint-dismiss';

  // iOS Safari only. `iP(hone|ad|od)` is the device token; `Safari/` is the engine's own token;
  // the four other-engine tokens are Chrome/Firefox/Edge/Opera wearing an iOS UA and are NOT Safari (a
  // Home Screen install from them is a different flow with a different manifest story).
  function isIosSafari(ua) {
    const s = String(ua || '');
    return /iP(hone|ad|od)/.test(s) && /Safari\//.test(s) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(s);
  }

  // public/m/app.js:5025 `mobileDisplayMode()`'s two-line standalone test, replicated rather than
  // imported (app.js is line-frozen; this module must add zero lines to it): standalone is EITHER the
  // iOS-only `navigator.standalone` OR the `(display-mode: standalone)` media query.
  function isStandalone(env) {
    return env.standalone === true || env.displayModeStandalone === true;
  }

  /**
   * The pure decision. `env` is
   * `{ userAgent, standalone, displayModeStandalone, dismissed }`:
   *   - `userAgent`             — navigator.userAgent;
   *   - `standalone`            — navigator.standalone (iOS only; undefined elsewhere);
   *   - `displayModeStandalone` — matchMedia('(display-mode: standalone)').matches;
   *   - `dismissed`             — the localStorage flag (or the page's in-memory dismissal).
   * True only for iOS Safari, NOT standalone, NOT dismissed.
   */
  function shouldShow(env) {
    const e = env || {};
    if (!isIosSafari(e.userAgent)) return false;
    if (isStandalone(e)) return false;
    return e.dismissed !== true;
  }

  // Every storage access is best-effort, with an explicit disposition and NO throw outward. A
  // denied or absent localStorage (private mode, a bare module sandbox) must not stop the hint from
  // showing, and a dismissal must still hide it for the page's lifetime.
  function readDismissed(win) {
    try { return win.localStorage.getItem(STORAGE_KEY) === '1'; }
    catch { /* expected: privacy mode may deny localStorage reads */ return false; }
  }

  function writeDismissed(win) {
    try { win.localStorage.setItem(STORAGE_KEY, '1'); }
    catch { /* expected: privacy mode may deny localStorage writes */ }
  }

  // The page's in-memory dismissal: when localStorage is unavailable this is what keeps a dismissed
  // hint hidden until the next load.
  let dismissedInMemory = false;

  /** Build the live env from the page (the same shape `shouldShow` takes). */
  function currentEnv(win, nav) {
    let displayModeStandalone = false;
    try {
      displayModeStandalone = !!(win.matchMedia && win.matchMedia('(display-mode: standalone)').matches);
    } catch { /* expected: matchMedia is absent or throws in a bare sandbox */ displayModeStandalone = false; }
    return {
      userAgent: (nav && nav.userAgent) || '',
      standalone: (nav && nav.standalone) === true,
      displayModeStandalone,
      dismissed: dismissedInMemory || readDismissed(win),
    };
  }

  /**
   * Unhide the hint when `shouldShow` holds and wire "Got it" to dismiss it for good. Returns a
   * small handle (useful to a unit test) or null when the element is missing or the hint stays hidden.
   */
  function install(win, doc) {
    const hint = doc.getElementById(ELEMENT_ID);
    if (!hint) return null;
    const env = currentEnv(win, win.navigator);
    if (!shouldShow(env)) { hint.hidden = true; return null; }
    hint.hidden = false;
    const button = doc.getElementById(BUTTON_ID);
    if (button) {
      button.addEventListener('click', () => {
        dismissedInMemory = true;
        writeDismissed(win);
        hint.hidden = true;
      });
    }
    return { env, element: hint, button };
  }

  const api = Object.freeze({ STORAGE_KEY, ELEMENT_ID, BUTTON_ID, shouldShow, install });
  root.PhoneHomeScreenHint = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  // The script tag sits at the end of public/m/index.html, so #detail-view and the hint exist by the
  // time this runs; the guard keeps the DOMContentLoaded path for any other load order (exactly
  // scroll-nav.js / show-less-dock.js's install()).
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => { install(window, document); }, { once: true });
    } else {
      install(window, document);
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
