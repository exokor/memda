'use strict';
//@provides: DESKTOP_PAIRING_POLL_MS, DESKTOP_PAIRING_PENDING_URL, DESKTOP_PAIRING_CARD_TITLE, DESKTOP_PAIRING_HOST_ID, desktopPairingDecideUrl, desktopPairingCardHtml, desktopPairingCardsHtml, createDesktopPairingCardController, installDesktopPairingCard, focusDesktopPairingCard

// The PHONE half of the
// browser pairing: one card per pending request — "A browser wants to act as you", the browser label,
// the 6-digit code, and two plain buttons. One tap each, no passkey.
//
// Reads go through the app's own authenticated `request` (public/m/app.js `api()`), never a raw fetch —
// the phone device token is what proves the caller to the coordinator (lib/desktop-pairing-api.js
// `isOwnerProvenCaller`). The module polls `GET /api/auth/desktop-pairing/pending` every 10 s WHILE THE
// PAGE IS VISIBLE, and a failed read paints nothing (no error card, ever).
//
// No red text anywhere — the Deny button is neutral, and no class here carries a colour.
//
// Dual browser/node: a browser global for the phone shell, plus module.exports for the node unit tests.

(function exposeDesktopPairingCard(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.CTMDesktopPairingCard = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createDesktopPairingCardApi() {
  const DESKTOP_PAIRING_POLL_MS = 10000;
  const DESKTOP_PAIRING_PENDING_URL = '/api/auth/desktop-pairing/pending';
  const DESKTOP_PAIRING_CARD_TITLE = 'A browser wants to act as you';
  const DESKTOP_PAIRING_HOST_ID = 'desktop-pairing-host';
  // The ONE mount's card + read path, so the push deep link can reveal it. Null until then.
  let _installed = null;

  function escHtml(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function desktopPairingDecideUrl(id, action) {
    const verb = action === 'deny' ? 'deny' : 'approve';
    return '/api/auth/desktop-pairing/' + encodeURIComponent(String(id == null ? '' : id)) + '/' + verb;
  }

  /** One request as a card. Every value is escaped — a machine label is another machine's text. */
  function desktopPairingCardHtml(request) {
    const r = request || {};
    const id = String(r.id === null || r.id === undefined ? '' : r.id);
    const label = String(r.machine_label || '').trim() || 'A browser';
    const code = String(r.code || '').trim();
    return ''
      + '<div class="desktop-pairing-card" data-pairing-id="' + escHtml(id) + '">'
      + '<p class="desktop-pairing-card-title">' + escHtml(DESKTOP_PAIRING_CARD_TITLE) + '</p>'
      + '<p class="desktop-pairing-card-label">' + escHtml(label) + '</p>'
      + '<p class="desktop-pairing-card-code">' + escHtml(code) + '</p>'
      + '<div class="desktop-pairing-card-actions">'
      + '<button type="button" class="desktop-pairing-btn desktop-pairing-approve" data-pairing-decision="approve" data-pairing-id="' + escHtml(id) + '">Approve</button>'
      + '<button type="button" class="desktop-pairing-btn desktop-pairing-deny" data-pairing-decision="deny" data-pairing-id="' + escHtml(id) + '">Deny</button>'
      + '</div>'
      + '</div>';
  }

  function desktopPairingCardsHtml(requests) {
    const list = Array.isArray(requests) ? requests : [];
    return list.map(desktopPairingCardHtml).join('');
  }

  // The card's own styles, injected once by `installDesktopPairingCard` — public/m/app.css is not
  // touched, so the phone's stylesheet stays where it is. No colour here is red, and every
  // row wraps rather than overflowing.
  const DESKTOP_PAIRING_STYLE = ''
    + '.desktop-pairing-host { display: block; margin: 0 0 10px; }'
    + '.desktop-pairing-host[hidden] { display: none; }'
    + '.desktop-pairing-card { box-sizing: border-box; max-width: 100%; margin: 0 0 10px; padding: 12px 14px;'
    + ' border: 1px solid #414868; border-radius: 10px; background: #1f2335; color: #c0caf5; overflow-wrap: anywhere; }'
    + '.desktop-pairing-card-title { margin: 0 0 4px; font-weight: 650; }'
    + '.desktop-pairing-card-label { margin: 0 0 8px; color: #a9b1d6; font-size: 14px; }'
    + '.desktop-pairing-card-code { margin: 0 0 12px; font: 700 26px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: .14em; }'
    + '.desktop-pairing-card-actions { display: flex; gap: 10px; }'
    + '.desktop-pairing-btn { flex: 1 1 0; min-height: 44px; border: 1px solid #414868; border-radius: 8px; padding: 10px 14px; font: inherit; font-weight: 650; cursor: pointer; }'
    + '.desktop-pairing-approve { background: #7aa2f7; border-color: #7aa2f7; color: #16161e; }'
    + '.desktop-pairing-deny { background: transparent; color: #c0caf5; }';

  /**
   * The DOM-free controller. `request(path, options)` is the phone app's authenticated api(); a read
   * that rejects paints nothing; Approve/Deny POST the decision and then re-read.
   */
  function createDesktopPairingCardController(options = {}) {
    const request = typeof options.request === 'function' ? options.request : null;
    const debug = typeof options.debug === 'function' ? options.debug : () => {};
    const onRequests = typeof options.onRequests === 'function' ? options.onRequests : () => {};
    const pollMs = Number.isFinite(Number(options.pollMs)) ? Math.max(0, Number(options.pollMs)) : DESKTOP_PAIRING_POLL_MS;

    async function readPending() {
      if (!request) return null;
      try {
        const payload = await request(DESKTOP_PAIRING_PENDING_URL, { method: 'GET', headers: { Accept: 'application/json' } });
        if (!payload || payload.ok !== true || !Array.isArray(payload.requests)) return null;
        return payload.requests;
      } catch (error) {
        debug('pending read failed', error);
        return null; // a failed read is "no answer": the caller paints nothing
      }
    }

    async function refresh() {
      const requests = await readPending();
      if (requests === null) return null; // failed read → paint nothing
      onRequests(requests);
      return requests;
    }

    async function decide(id, action) {
      if (!request) return false;
      try {
        await request(desktopPairingDecideUrl(id, action), { method: 'POST', authScope: 'action', headers: { Accept: 'application/json' } });
        return true;
      } catch (error) {
        debug('pairing decision failed', action, error);
        return false;
      } finally {
        await refresh();
      }
    }

    function decideFromEvent(event) {
      const target = event && event.target;
      if (!target || typeof target.getAttribute !== 'function') return null;
      const decision = target.getAttribute('data-pairing-decision');
      if (decision !== 'approve' && decision !== 'deny') return null;
      const id = target.getAttribute('data-pairing-id');
      if (!id) return null;
      void decide(id, decision === 'deny' ? 'deny' : 'approve');
      return { id, decision };
    }

    return { refresh, decide, decideFromEvent, pollMs };
  }

  /**
   * Phone wiring: mount into `container`, poll every 10 s only while the page is visible, and decide on
   * a delegated click. Returns the controller (or null when there is no host element).
   */
  function installDesktopPairingCard(deps = {}) {
    const doc = deps.document || (typeof document !== 'undefined' ? document : null);
    if (!doc) return null;
    const container = typeof deps.container === 'function' ? deps.container() : deps.container;
    if (!container) return null;
    _installed = null;
    ensureStyle(doc);
    container.hidden = true;
    const win = deps.window || (typeof window !== 'undefined' ? window : null);
    const controller = createDesktopPairingCardController({
      request: deps.request,
      pollMs: deps.pollMs,
      debug: deps.debug,
      onRequests: (requests) => {
        container.innerHTML = desktopPairingCardsHtml(requests);
        container.hidden = requests.length === 0;
      },
    });
    container.addEventListener('click', (event) => { controller.decideFromEvent(event); });
    let timer = null;
    const isVisible = () => !doc.hidden;
    const tick = () => { if (isVisible()) void controller.refresh(); };
    const startTimer = () => {
      if (timer !== null) clearInterval(timer);
      timer = setInterval(tick, controller.pollMs);
    };
    if (win && typeof win.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', () => { if (isVisible()) tick(); });
    }
    tick();
    startTimer();
    controller.stop = () => { if (timer !== null) clearInterval(timer); timer = null; };
    // The push deep link needs to reach THIS mount's card and this mount's read path.
    _installed = { container: container, controller: controller };
    return controller;
  }

  /**
   * The push deep link
   * (`/m/#desktop-pairing`) lands the owner on the phone app's Status view; this brings the pairing card
   * into view. The card is hidden until a read finds a pending request, so when nothing is painted yet one
   * read is taken first — the push can beat the 10 s poll. Returns true when the card is on screen, else a
   * promise of that verdict. A module that was never installed, or a failed read, reveals nothing and
   * never throws.
   */
  function focusDesktopPairingCard() {
    const installed = _installed;
    if (!installed || !installed.container) return false;
    const container = installed.container;
    const reveal = () => {
      if (container.hidden) return false;
      if (typeof container.scrollIntoView === 'function') container.scrollIntoView({ block: 'start' });
      if (typeof container.focus === 'function') container.focus();
      return true;
    };
    if (reveal()) return true;
    const controller = installed.controller;
    if (!controller || typeof controller.refresh !== 'function') return false;
    return Promise.resolve(controller.refresh()).then(reveal,
      () => false /* expected: a failed read paints nothing — the push simply had no card to scroll to */);
  }

  function ensureStyle(doc) {
    if (doc.getElementById('desktop-pairing-style')) return;
    const style = doc.createElement('style');
    style.id = 'desktop-pairing-style';
    style.textContent = DESKTOP_PAIRING_STYLE;
    (doc.head || doc.documentElement).appendChild(style);
  }

  return {
    DESKTOP_PAIRING_POLL_MS,
    DESKTOP_PAIRING_PENDING_URL,
    DESKTOP_PAIRING_CARD_TITLE,
    DESKTOP_PAIRING_HOST_ID,
    desktopPairingDecideUrl,
    desktopPairingCardHtml,
    desktopPairingCardsHtml,
    createDesktopPairingCardController,
    installDesktopPairingCard,
    focusDesktopPairingCard,
  };
});
