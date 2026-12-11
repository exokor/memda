'use strict';

// The client half of screenshot pickup: the persistent "Screenshot waiting" card, the recent-capture
// read, and the hotkey health banner.
//
// Why a card and not a toast: the toast this replaces auto-dismissed after 3.5 s, was invisible in a
// hidden tab, and named an "Images" page that does not exist. A capture the
// server saved and this page could not open used to vanish with no trace the owner could act on.
//
// Every DOM write is guarded: a UI nicety must never break screenshot routing. All reads are plain
// interactive fetches (NOT CTMNet.bulk — the bulk lane is for background
// reads and this one is user-visible), throttled so a focus storm cannot spam the server.

(function initScreenshotPickupUi() {
  const CARD_TTL_MS = 10 * 60 * 1000;
  const RING_TTL_MS = 10 * 60 * 1000;
  const RECENT_THROTTLE_MS = 10 * 1000;
  const HEALTH_THROTTLE_MS = 60 * 1000;

  // The "plain reason" per route outcome. An unrecognized outcome falls back to its own name,
  // which is still better than silence.
  const REASON_TEXT = {
    'identity-failed': "this window failed its identity check",
    'image-load-failed': "the image didn't load in time",
    'lease-missing': 'this window lost its session lease',
    'store-missing': 'this window has no local storage for the claim',
    'overlay-busy': 'the editor was busy',
    superseded: 'another window took it over first',
    'socket-missed': "it arrived while this page wasn't connected",
    permission: 'Screen Recording is off, so the capture was refused',
  };

  const cards = new Map(); // filename -> { el, ts }
  // Filenames this page has already handled — it opened them, or it is holding them
  // deferred — so a ring read that races the server-side ack never paints a spurious "Screenshot
  // waiting" card for a shot that just opened (filename -> ts, pruned on the same TTL as the ring).
  const handled = new Map();
  const RAIL_BANNER_ID = 'ctm-hotkey-health';
  const frameOwner = {}; // requestOwnerFrame slot holder (core/frame-slot.js): one pending scroll per frame
  let lastRecentAt = 0;
  let lastHealthAt = 0;
  let lastHealthState = null;
  let lastHealth = null;
  let healthUnsupported = false;

  function clock(ts) {
    const value = Number.isFinite(ts) ? ts : Date.now();
    try { return new Date(value).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
    catch { /* expected: a locale without time formatting still gets the text */ return new Date(value).toISOString(); }
  }

  function cardMessage(ts, reason) {
    return `Your screenshot from ${clock(ts)} is saved but didn't open (${REASON_TEXT[reason] || reason || 'unknown reason'}).`;
  }

  function styleOnce() {
    if (document.getElementById('ctm-screenshot-pickup-style')) return;
    const style = document.createElement('style');
    style.id = 'ctm-screenshot-pickup-style';
    style.textContent = [
      '#ctm-screenshot-waiting-host{position:fixed;right:16px;bottom:16px;z-index:100050;display:flex;flex-direction:column;gap:8px;max-width:360px;pointer-events:none}',
      '.ctm-screenshot-card{pointer-events:auto;background:var(--bg-card,#1f2029);color:var(--fg,#c8cdf5);border:1px solid var(--yellow,#e0af68);border-radius:10px;padding:12px 14px;font-size:13px;line-height:1.5;box-shadow:0 6px 24px rgba(0,0,0,.35)}',
      '.ctm-screenshot-card .ctm-shot-actions{display:flex;gap:8px;margin-top:10px}',
      '.ctm-screenshot-card button{font:inherit;padding:4px 10px;border-radius:6px;border:1px solid var(--border,#3b3d52);background:transparent;color:inherit;cursor:pointer}',
      '.ctm-screenshot-card button.primary{background:var(--accent,#7aa2f7);border-color:var(--accent,#7aa2f7);color:#0d1117}',
      // The rail's own styles (incl. .ctm-notice-dismiss) moved to public/js/core/notice-rail.js:
      // the rail renderer owns its CSS now, not this card module.
      '.ctm-hotkey-settings-row{display:flex;gap:10px;align-items:center;justify-content:space-between;font-size:12px;color:var(--fg-dim,#8b90b5);padding:8px 0;border-top:1px solid var(--border,#3b3d52);margin-top:12px}',
      '.ctm-hotkey-settings-meta{display:flex;gap:10px;align-items:center;flex-wrap:wrap;justify-content:flex-end}',
      '.ctm-hotkey-install-btn{font:inherit;padding:3px 10px;border-radius:6px;border:1px solid var(--accent,#7aa2f7);background:transparent;color:var(--accent,#7aa2f7);cursor:pointer}',
      '.ctm-hotkey-install-btn:hover{background:var(--accent,#7aa2f7);color:#0d1117}',
      '.ctm-hotkey-install-btn:disabled{opacity:.6;cursor:default}',
      '.ctm-hotkey-install-progress{font-size:11px;color:var(--fg-dim,#8b90b5)}',
    ].join('\n');
    document.head.appendChild(style);
  }

  function host() {
    let el = document.getElementById('ctm-screenshot-waiting-host');
    if (!el) {
      el = document.createElement('div');
      el.id = 'ctm-screenshot-waiting-host';
      document.body.appendChild(el);
    }
    // Notification-tier order (public/js/core/top-layer-order.js): the waiting stack is a notification
    // host and must draw above the open owner-ask panel (both live in the top layer). A no-op in a
    // realm that did not load that module — the stack then keeps its own z-index (100050).
    if (typeof registerNotificationLayer === 'function') {
      try { registerNotificationLayer(el, () => el.children.length > 0); } catch { /* expected: layering is cosmetic — a host that refuses the popover attribute keeps its z-index */ }
    }
    return el;
  }

  /** Put the waiting stack where the top layer puts it: above the open ask panel, or out of the top
   *  layer when it holds no card. A no-op without the top-layer module (or a missing host). */
  function syncWaitingHostLayer() {
    if (typeof syncNotificationLayer !== 'function') return;
    const el = document.getElementById('ctm-screenshot-waiting-host');
    if (!el) return;
    try { syncNotificationLayer(el); } catch { /* expected: layering is cosmetic — it must never break screenshot routing */ }
  }

  function removeCard(filename) {
    const entry = cards.get(filename);
    if (!entry) return;
    try { entry.el.remove(); } catch { /* expected: the node may already be detached */ }
    cards.delete(filename);
    syncWaitingHostLayer();
  }

  // Every request here is same-origin and must carry the page's app token (`public/index.html:3442`
  // `const state = window._ctmState = {...}`). The app's own siblings send it BOTH ways: an
  // interactive GET as `?token=` (`public/index.html:11610` image-drafts read;
  // `public/js/review-sources-panel.js:122` reviews/sources) and a POST as
  // `Authorization: Bearer <token>` (`public/index.html:26670`, `public/js/core/grant-card.js:1172`
  // `_desktopInit`). The server accepts either — `server/parts/11-authorize-ws.js:85` `getAuthToken`
  // is `url.searchParams.get('token') || bearer || ctm_token cookie` — and `public/js/queue-remote-send.js:366-368`
  // already sends both for a gesture POST. Sending both, as that sibling does, is what lets a
  // remote/hub-forwarded tab (no loopback cookie) read the list and ack.
  function appToken() {
    const state = typeof window !== 'undefined' ? window._ctmState : null;
    return state && state.token ? String(state.token) : '';
  }

  function overlayFetch(url, init) {
    const token = appToken();
    const options = Object.assign({}, init);
    const headers = Object.assign({}, options.headers);
    if (token) headers.Authorization = 'Bearer ' + token;
    options.headers = headers;
    let target = String(url);
    if (token && target.indexOf('token=') < 0) {
      target += (target.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(token);
    }
    return fetch(target, options);
  }

  function ackCapture(filename, action) {
    try {
      return overlayFetch(`/api/screenshot/recent/${encodeURIComponent(filename)}/ack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      }).catch(() => { /* expected: a failed ack must never break the card */ return null; });
    } catch { /* expected: a failed ack must never break the card */ return Promise.resolve(null); }
  }

  function openCapture(capture) {
    try {
      if (typeof window.openScreenshotCaptureFromCard === 'function') return Promise.resolve(window.openScreenshotCaptureFromCard(capture));
    } catch { /* expected: the route is advisory here — a throw keeps the card instead of opening */ }
    return Promise.resolve(false);
  }

  function markHandled(filename, now) {
    const name = String(filename || '');
    if (!name) return;
    handled.set(name, Number.isFinite(now) ? now : Date.now());
  }

  // A permission card has nothing to open (the capture was refused, no file exists),
  // so it shows Dismiss only — `dismissOnly` drops the Open button rather than rendering a dead one.
  function buildCard({ filename, ts, reason, message, onOpen, dismissOnly }) {
    const el = document.createElement('div');
    el.className = 'ctm-screenshot-card';
    el.setAttribute('data-screenshot-filename', filename);
    el.setAttribute('role', 'status');
    const text = document.createElement('div');
    text.className = 'ctm-shot-text';
    text.textContent = message || cardMessage(ts, reason);
    const actions = document.createElement('div');
    actions.className = 'ctm-shot-actions';
    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.setAttribute('data-action', 'dismiss');
    dismissBtn.textContent = 'Dismiss';
    dismissBtn.addEventListener('click', () => { removeCard(filename); markHandled(filename); void ackCapture(filename, 'dismissed'); });
    if (!dismissOnly) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'primary';
      openBtn.setAttribute('data-action', 'open');
      openBtn.textContent = 'Open';
      // The open path (the route) acks `opened` itself — this card does not POST a second ack.
      openBtn.addEventListener('click', async () => {
        let opened = false;
        try { opened = await (onOpen ? onOpen() : openCapture({ filename, ts })) === true; }
        catch { /* expected: a failed open keeps the card — the capture is still saved */ opened = false; }
        if (opened) removeCard(filename);
      });
      actions.append(openBtn, dismissBtn);
    } else {
      actions.append(dismissBtn);
    }
    el.append(text, actions);
    return el;
  }

  // Idempotent per filename: a second broadcast (or a ring read racing a broadcast) reuses the card.
  function showWaitingCard({ filename, ts, reason, message, onOpen, dismissOnly } = {}) {
    const name = String(filename || '');
    if (!name) return null; // nothing to name the capture by — the ring/broadcast always carries one
    styleOnce();
    if (cards.has(name)) return cards.get(name).el;
    const at = Number.isFinite(ts) ? ts : Date.now();
    const el = buildCard({ filename: name, ts: at, reason, message, onOpen, dismissOnly });
    cards.set(name, { el, ts: at });
    host().appendChild(el);
    syncWaitingHostLayer(); // a new card puts the stack in the top layer, above the ask panel
    return el;
  }

  // A permission failure is shown as a card, never as a transient toast —
  // and with Dismiss only, because a refused capture has no file to open.
  function showPermissionCard(payload = {}) {
    const permission = payload.permission || {};
    const filename = payload.file || `permission:${payload.ts || Date.now()}`;
    const message = permission.hint || permission.error || 'CTM could not take the screenshot: Screen Recording is off.';
    return showWaitingCard({ filename, ts: payload.ts, reason: 'permission', message, dismissOnly: true });
  }

  function sweepCards(now) {
    for (const [filename, entry] of [...cards]) {
      if ((now - entry.ts) > CARD_TTL_MS) removeCard(filename);
    }
    for (const [filename, ts] of [...handled]) {
      if ((now - ts) > RING_TTL_MS) handled.delete(filename);
    }
  }

  function recentCaptureKeys(captures) {
    return new Set(captures.map((capture) => String(capture.filename || '')));
  }

  // Boot, WS reconnect and window focus read the server's ring. A capture this page has
  // no card for and that no tab opened becomes a `socket-missed` card; a card whose capture is gone
  // from the ring was opened or dismissed elsewhere (or expired) and is removed.
  function refreshRecent({ force = false } = {}) {
    const now = Date.now();
    if (!force && (now - lastRecentAt) < RECENT_THROTTLE_MS) return Promise.resolve();
    lastRecentAt = now;
    sweepCards(now);
    return overlayFetch('/api/screenshot/recent', { headers: { Accept: 'application/json' } })
      .then((res) => (res && res.ok ? res.json() : null))
      .then((data) => {
        if (!data || !Array.isArray(data.captures)) return;
        const pending = recentCaptureKeys(data.captures);
        for (const capture of data.captures) {
          if (!capture || !capture.filename) continue;
          const name = String(capture.filename);
          if (cards.has(name) || handled.has(name)) continue;
          showWaitingCard({ filename: capture.filename, ts: capture.ts, reason: 'socket-missed' });
        }
        for (const [filename, entry] of [...cards]) {
          if (!pending.has(filename) && (Date.now() - entry.ts) > 1500) removeCard(filename);
        }
      })
      .catch(() => { /* expected: a failed read is silent — the next focus retries it */ return null; });
  }

  // The states whose Rail action re-reads the health. Every other
  // broken state keeps pointing at Settings, where the fix actually lives.
  const RECHECK_STATES = new Set(['unreachable', 'capture_failed']);

  // HH:MM:SS for the "Checked at …" line. Built by hand (not toLocaleTimeString) so the
  // format is fixed, not the host locale's.
  function clockSeconds() {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  }

  // The success toast, through the page's ONE toast helper (public/js/core/02-toast.js). The
  // rate limit is off so the owner always sees the outcome; a page with no toast helper is silent.
  function notifyReachable() {
    try {
      const helper = typeof window !== 'undefined' && typeof window.toast === 'function' ? window.toast : null;
      if (helper) helper('Screenshot hotkey: CTM is reachable again.', { key: 'hotkey-recheck', rateLimitMs: 0 });
    } catch { /* expected: a toast is advisory — never break the health read */ }
  }

  // The one shape the rail expects: a banner whose dismiss key is its state + the incident
  // time, so a NEW error time re-shows it while an unchanged one stays dismissed.
  function healthBannerPatch(health, text) {
    const state = health && health.state;
    const detail = (health && health.detail) || {};
    return {
      upsertBanner: {
        id: RAIL_BANNER_ID,
        severity: 'warning',
        text: text != null ? text : ((health && health.reason) || 'The screenshot hotkey is not working.'),
        dismissKey: String(state) + '|' + String(detail.lastErrorAt || ''),
        actions: [{
          label: RECHECK_STATES.has(state) ? 'Check again' : 'Fix in Settings',
          pendingLabel: 'Checking…',
          onClick: () => {
            if (RECHECK_STATES.has(state)) return checkAgain();
            openIntegrationsSettings();
            return undefined;
          },
        }],
      },
    };
  }

  // "Check again" re-reads the verdict. Resolved ok/unsupported → the banner is already gone
  // (applyHealthNotice removed it) and the owner gets the success toast. Still broken → the SAME
  // line is re-upserted with the reason plus what this click actually learned. A failed read rejects,
  // so the rail paints `Failed: HTTP <status>`.
  function checkAgain() {
    return refreshHealth({ force: true, report: true }).then((newState) => {
      if (newState === 'ok' || newState === 'unsupported' || newState == null) { notifyReachable(); return; }
      const store = typeof window !== 'undefined' ? window.__ctmPresentationStore : null;
      if (!store || typeof store.updatePresentationState !== 'function') return;
      const reason = (lastHealth && lastHealth.reason) || 'The screenshot hotkey is not working.';
      store.updatePresentationState(healthBannerPatch(lastHealth, `${reason} Checked at ${clockSeconds()}: the last hotkey press still failed.`));
    });
  }

  // "Fix in Settings" must actually OPEN the Settings panel at Integrations. `SETUP.showTab`
  // (`public/js/setup.js` `_setSetupActiveTab`) only toggles the sections INSIDE the panel and never
  // opens it, so a click on it did nothing visible. The global
  // `showSetupPanel({ tab })` (`public/js/app/backups-panel.js`) is the function that runs
  // `activateTab('setup')` first; fall back to SETUP.showTab for a page that lacks it, then scroll the
  // hotkey row into view once the panel has painted.
  function openIntegrationsSettings() {
    try {
      if (typeof window.showSetupPanel === 'function') window.showSetupPanel({ tab: 'integrations' });
      else if (window.SETUP && typeof window.SETUP.showTab === 'function') window.SETUP.showTab('integrations');
    } catch { /* expected: no Settings shell on this page */ }
    scrollHotkeyRowIntoView();
  }

  function scrollHotkeyRowIntoView() {
    const scroll = () => {
      const row = document.getElementById('setup-screenshot-hotkey-row');
      if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return Boolean(row);
    };
    if (scroll()) return;
    // The panel re-renders on activateTab; one more try after the paint. Routed through the page's ONE
    // frame-slot primitive (core/frame-slot.js) so a focus storm cannot stack frames while hidden.
    try {
      if (typeof requestOwnerFrame === 'function') {
        requestOwnerFrame(frameOwner, 'hotkeyRowScroll', () => { try { scroll(); } catch { /* expected: a detached row is not fatal */ } });
      }
    } catch { /* expected: no frame primitive outside a browser */ }
  }

  // The health line is a page-level BANNER, so it is published to the page's ONE
  // banner writer — the presentation arbiter's rail (`public/js/presentation-arbiter.js`
  // `applyPresentation`, the only sanctioned occluding/banner DOM owner). This module never appends
  // fixed-position DOM itself; the arbiter's `renderRail` (wired in public/index.html) paints the
  // line, and a page with no arbiter store (a bare harness) simply shows nothing. `ok`/`unsupported`
  // REMOVE the entry, so a stale banner can never claim a broken hotkey.
  function applyHealthNotice(health) {
    const store = typeof window !== 'undefined' ? window.__ctmPresentationStore : null;
    if (!store || typeof store.updatePresentationState !== 'function') return;
    const state = health && health.state;
    if (!health || state === 'ok' || state === 'unsupported') {
      store.updatePresentationState({ removeBanner: RAIL_BANNER_ID });
      return;
    }
    store.updatePresentationState(healthBannerPatch(health));
  }

  // The label the row's install button carries for a broken state: "Install" only when nothing is
  // installed; every other broken state is a repair of an existing install.
  function installButtonLabel(state) {
    return state === 'not_installed' ? 'Install' : 'Reinstall';
  }

  // The Integrations row's Install/Reinstall button: POST /api/hotkey/install with the page's own
  // authenticated fetch (overlayFetch), report progress inline, then re-read the health verdict so the
  // banner and row reflect the new truth. On `ok` the banner is removed by applyHealthNotice.
  async function installHotkey(row, button, state) {
    if (button.dataset.busy === 'true') return undefined;
    button.dataset.busy = 'true';
    button.disabled = true;
    const progress = row.querySelector('.ctm-hotkey-install-progress');
    const setProgress = (text) => { if (progress) progress.textContent = text; };
    setProgress('Installing…');
    try {
      const res = await overlayFetch('/api/hotkey/install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 'error'));
      setProgress('Installed. Rechecking…');
      await refreshHealth({ force: true });
      setProgress('');
    } catch (err) {
      setProgress('Install failed' + (err && err.message ? ': ' + err.message : ''));
    } finally {
      button.disabled = false;
      button.dataset.busy = 'false';
    }
    return undefined;
  }

  function renderSettingsRow(health) {
    const section = document.getElementById('setup-section-integrations');
    if (!section) return;
    let row = document.getElementById('setup-screenshot-hotkey-row');
    if (!row) {
      row = document.createElement('div');
      row.id = 'setup-screenshot-hotkey-row';
      row.className = 'ctm-hotkey-settings-row';
      const label = document.createElement('span');
      label.className = 'ctm-hotkey-settings-label';
      label.textContent = 'Screenshot hotkey';
      const meta = document.createElement('span');
      meta.className = 'ctm-hotkey-settings-meta';
      const status = document.createElement('span');
      status.className = 'ctm-hotkey-settings-status';
      const progress = document.createElement('span');
      progress.className = 'ctm-hotkey-install-progress';
      meta.append(status, progress);
      row.append(label, meta);
      section.appendChild(row);
    }
    const status = row.querySelector('.ctm-hotkey-settings-status');
    status.textContent = health.state === 'ok' ? 'Working' : (health.reason || 'Not working');
    const meta = row.querySelector('.ctm-hotkey-settings-meta');
    if (!meta) return;
    let button = meta.querySelector('.ctm-hotkey-install-btn');
    if (health.state === 'ok') {
      if (button) button.remove();
      return;
    }
    if (!button) {
      button = document.createElement('button');
      button.type = 'button';
      button.className = 'ctm-hotkey-install-btn';
      button.addEventListener('click', () => { void installHotkey(row, button, button.dataset.state || ''); });
      meta.appendChild(button);
    }
    button.dataset.state = String(health.state || '');
    button.textContent = installButtonLabel(health.state);
  }

  // On macOS hubs (`supported: true`) the page reads the status at boot and on focus, at most
  // once per 60 s. Nothing is shown for `ok` or `unsupported`.
  // `report:true` resolves to the NEW state and turns a failed read into a named rejection
  // (`HTTP <status>` / `network error: <message>`), which is what the rail's "Check again" needs; the
  // default path stays silent, exactly as before.
  function refreshHealth({ force = false, report = false } = {}) {
    // A non-darwin host answers `supported: false`, an answer that cannot change for the life of this
    // page — stop asking after the first one (an unknown or failed read does NOT latch, so a transient
    // error still retries on the next focus).
    if (healthUnsupported) return Promise.resolve(report ? lastHealthState : undefined);
    const now = Date.now();
    if (!force && (now - lastHealthAt) < HEALTH_THROTTLE_MS) return Promise.resolve(report ? lastHealthState : undefined);
    lastHealthAt = now;
    return overlayFetch('/api/hotkey/status', { headers: { Accept: 'application/json' } })
      .then((res) => {
        if (!res || !res.ok) {
          const error = new Error('HTTP ' + String((res && res.status) || 0));
          error.isHttpStatus = true;
          throw error;
        }
        return res.json();
      })
      .then((data) => {
        if (!data) return null;
        if (data.supported !== true) { if (data.supported === false) healthUnsupported = true; return lastHealthState; }
        lastHealth = data.health || null;
        lastHealthState = data.health ? data.health.state : null;
        if (data.health) { applyHealthNotice(data.health); renderSettingsRow(data.health); }
        return lastHealthState;
      })
      .catch((error) => {
        if (report) throw (error && error.isHttpStatus) ? error : new Error('network error: ' + String((error && error.message) || error));
        return null; /* expected: a failed status read is silent — the next focus retries it */
      });
  }

  function init() {
    try {
      styleOnce();
      window.addEventListener('focus', () => { void refreshRecent(); void refreshHealth(); });
      document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'hidden') { void refreshRecent(); void refreshHealth(); } });
      // After a CTM restart the page re-reads health with no click, so a stale "couldn't reach
      // CTM" bar clears by itself once the server is back (and stops showing pre-restart errors).
      window.addEventListener('ctm-ws-reconnect', () => { void refreshRecent({ force: true }); void refreshHealth({ force: true }); });
      void refreshRecent();
      void refreshHealth();
    } catch { /* expected: a UI nicety must never break the page's boot */ }
  }

  // The router calls these on every `opened`/`deferred` outcome so a ring read that
  // races the server-side ack paints no card for a capture this page already handled.
  const api = { showWaitingCard, showPermissionCard, refreshRecent, refreshHealth, init, cardMessage, REASON_TEXT, noteOpened: markHandled, noteDeferred: markHandled, installHotkey, openIntegrationsSettings, renderSettingsRow, _cards: cards, _handled: handled, _healthState: () => lastHealthState, _healthUnsupported: () => healthUnsupported };
  window.ScreenshotPickup = api;
  // The card function is also expected as a bare global; expose it too so either reading resolves.
  window.showScreenshotWaitingCard = showWaitingCard;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
