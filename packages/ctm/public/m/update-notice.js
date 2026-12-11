'use strict';

// The desktop page already shows an update banner (public/index.html showUpdateBanner, ~:3274) driven
// by GET /api/updates/check, whose answer the server gates on strictly-newer (server/boot.js:125-128),
// and installs it with POST /api/updates/apply behind the admin scope
// (lib/auth-rules.js:823). The phone had no update UI at all.
//
// The phone renders the server's OWN gated state and never compares versions itself, so the two
// surfaces can never disagree about which release is newer. The notice is passive until tapped; the one
// action (Update) posts the install directly, like every other phone mutation. The host page injects the
// request path: this module owns no fetch and no auth.
//
// `Later` remembers the dismissed latestVersion in localStorage under 'ctm.m.updateDismissed' (the
// desktop keeps `_updateDismissedVersion` in memory). Every storage access is wrapped: when storage
// throws (private mode, blocked origin), the notice still hides for this page view.
(function exposeMobileUpdateNotice(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMMobileUpdateNotice = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createMobileUpdateNoticeModule() {
  const DISMISS_KEY = 'ctm.m.updateDismissed';
  // Refresh on phone load, then on visibilitychange-to-visible, at most once per 10 minutes —
  // a phone flipped to the foreground every few seconds must not poll the registry endpoint.
  const REFRESH_THROTTLE_MS = 600000;
  const APPLYING_TEXT = 'Updating… CTM restarts when done.';
  const CHECK_PATH = '/api/updates/check';
  const APPLY_PATH = '/api/updates/apply';

  // The one rendering string (never a client-side version comparison: the server already decided).
  function noticeText(state) {
    return `Update available: v${state.currentVersion} → v${state.latestVersion}`;
  }

  // REPORT/HANDLE: storage is best-effort. A throw means "nothing remembered", never a broken notice.
  function readDismissed(win) {
    try { return String(win.localStorage.getItem(DISMISS_KEY) || ''); } catch { return ''; }
  }

  function writeDismissed(win, version) {
    try { win.localStorage.setItem(DISMISS_KEY, String(version)); return true; } catch { return false; }
  }

  function makeButton(doc, className, attribute, label) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = className;
    button.setAttribute(attribute, '');
    button.textContent = label;
    return button;
  }

  function install(deps = {}) {
    const request = deps.request;
    const container = deps.container;
    const win = deps.window || (typeof window !== 'undefined' ? window : null);
    const doc = deps.document || (win && win.document) || (typeof document !== 'undefined' ? document : null);
    if (typeof request !== 'function' || !doc) return null;

    let lastVisibilityRefreshAt = 0;

    const host = () => (typeof container === 'function' ? container() : container) || null;
    const clear = () => { const el = host(); if (el) el.textContent = ''; };

    function render(state, hostElement) {
      hostElement.textContent = '';
      const notice = doc.createElement('div');
      notice.className = 'update-notice';
      notice.setAttribute('role', 'status');
      const text = doc.createElement('span');
      text.className = 'update-notice-text';
      text.textContent = noticeText(state);
      const apply = makeButton(doc, 'update-notice-action', 'data-update-apply', 'Update');
      const later = makeButton(doc, 'update-notice-action update-notice-later', 'data-update-later', 'Later');
      later.addEventListener('click', () => {
        // Dismissal is remembered per latestVersion, and the notice hides for this page view either way.
        writeDismissed(win, state.latestVersion);
        clear();
      });
      apply.addEventListener('click', () => { void beginApply(state, hostElement); });
      notice.append(text, apply, later);
      hostElement.append(notice);
      return notice;
    }

    async function beginApply(state, hostElement) {
      try {
        await request(APPLY_PATH, { method: 'POST', body: { version: state.latestVersion } });
        const text = hostElement.querySelector('.update-notice-text');
        if (text) text.textContent = APPLYING_TEXT;
      } catch (err) {
        console.warn('[update-notice] apply failed:', err && err.message);
      }
    }

    async function refresh() {
      const hostElement = host();
      if (!hostElement) return null;
      let state = null;
      try {
        state = await request(CHECK_PATH);
      } catch (err) {
        // REPORT: a failed check renders nothing; the next visibility change re-checks.
        console.warn('[update-notice] check failed:', err && err.message);
        clear();
        return null;
      }
      if (!state || state.updateAvailable !== true || !state.latestVersion) {
        clear();
        return state || null;
      }
      if (String(state.latestVersion) === readDismissed(win)) {
        clear();
        return state;
      }
      render(state, hostElement);
      return state;
    }

    function onVisibilityChange() {
      if (doc.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastVisibilityRefreshAt < REFRESH_THROTTLE_MS) return;
      lastVisibilityRefreshAt = now;
      void refresh();
    }

    doc.addEventListener('visibilitychange', onVisibilityChange);
    void refresh(); // The phone checks once as it loads; visibility covers the rest.

    return { refresh, clear };
  }

  return {
    install,
    _forTest: { DISMISS_KEY, REFRESH_THROTTLE_MS, APPLYING_TEXT, CHECK_PATH, APPLY_PATH, noticeText, readDismissed, writeDismissed },
  };
});
