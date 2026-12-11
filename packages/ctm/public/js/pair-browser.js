//@provides: PAIR_BROWSER_POLL_MS, PAIR_BROWSER_HINT, PAIR_BROWSER_CONTINUE_LABEL, PAIR_BROWSER_NEW_CODE_LABEL, PAIR_BROWSER_NO_PHONE_TEXT, PAIR_BROWSER_PHONE_LINK_LABEL, PAIR_BROWSER_PHONE_LINK_HREF, pairStartUrl, pairCompleteUrl, pairBrowserCopy, pairBrowserLabel, pairBrowserApproverLine, createPairBrowserController, renderPairBrowser, mountPairBrowserPage
'use strict';
// The "Pair this browser"
// page's own module: it opens a pairing on the page's own machine (`POST
// /api/auth/desktop-pairing/start`, loopback) and polls `POST /api/auth/desktop-pairing/:id/complete`
// every 2 s until the owner taps Approve on their phone. Nothing on this page ever sees the token — the
// machine sets the HttpOnly `ctm_owner_device` cookie on the poll that completes (lib/desktop-pairing-api.js).
//
// Status note (design rule: a desktop browser never raises a pairing prompt):
// this page's one "Pair with Touch ID" button was removed — a desktop browser never raises a pairing
// prompt. The legacy code-entry flow below (get a code, approve it on the phone) is what remains. The
// server side is untouched: the presence key and its `POST /:id/presence-approve` door stay (see
// lib/desktop-pairing-api.js and lib/presence-helper.js), and pair-auto's build no longer renders a
// button that would call them.
//
// No red text anywhere, and no error code is ever printed. A transport or HTTP fault is not an
// event the owner must see — the module keeps polling and says so only through console.debug
// ("network failure → keep polling quietly"). The two plain-word terminal states are denial and expiry,
// each with one "Get a new code" button that opens a fresh pairing.
//
// Dual browser/node (the public/js/core/grant-card.js pattern): a browser global for the page, plus
// module.exports for tests. The controller is DOM-free — the caller injects fetch, timers and an
// `onState` sink — so tests drive it without jsdom.

(function exposePairBrowser(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && typeof root === 'object') root.CTMPairBrowser = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createPairBrowserApi() {
  const PAIR_BROWSER_POLL_MS = 2000;
  // The one plain line under the code.
  const PAIR_BROWSER_HINT = 'Open CTM on your phone and tap Approve for this code.';
  const PAIR_BROWSER_CONTINUE_LABEL = 'Continue to CTM';
  const PAIR_BROWSER_NEW_CODE_LABEL = 'Get a new code';
  // With no phone paired on the approving machine there is nothing to approve with, so the
  // page offers the phone-pairing step instead of a spinner. The link opens Settings -> Access, the one
  // place a QR for a new phone is created (public/index.html #setup&tab=access).
  const PAIR_BROWSER_NO_PHONE_TEXT = 'No phone is paired to approve this yet. Pair a phone on this computer first.';
  const PAIR_BROWSER_PHONE_LINK_LABEL = 'Pair a phone';
  const PAIR_BROWSER_PHONE_LINK_HREF = '/#setup&tab=access';

  // The views this page can be in, with the plain words each shows. `code`/`hint`/`phoneLink`/`paired`/
  // `retry` are which nodes are visible; no view carries a status code, an error code, or a colour.
  const PAIR_BROWSER_COPY = Object.freeze({
    working: Object.freeze({ status: 'Getting a code…', code: false, hint: false, phoneLink: false, paired: false, retry: false }),
    code: Object.freeze({ status: '', code: true, hint: true, phoneLink: false, paired: false, retry: false }),
    // The start response says the approving machine has zero live phones — say how to pair one.
    no_phone: Object.freeze({ status: PAIR_BROWSER_NO_PHONE_TEXT, code: false, hint: false, phoneLink: true, paired: false, retry: true }),
    paired: Object.freeze({ status: 'This browser is paired.', code: false, hint: false, phoneLink: false, paired: true, retry: false }),
    denied: Object.freeze({ status: 'This code was not approved. You can get a new one.', code: false, hint: false, phoneLink: false, paired: false, retry: true }),
    expired: Object.freeze({ status: 'This code expired. You can get a new one.', code: false, hint: false, phoneLink: false, paired: false, retry: true }),
  });

  function pairBrowserCopy(view) {
    return PAIR_BROWSER_COPY[view] || PAIR_BROWSER_COPY.working;
  }

  /**
   * The one line under the code telling the owner WHO will approve. With the coordinator's display
   * name ("Approve on your phone: open CTM on the coordinator."); with nothing known (a non-coordinator start,
   * or an older machine) it falls back to the plain hint, never an invented machine name.
   */
  function pairBrowserApproverLine(approver) {
    const name = approver && typeof approver === 'object' ? String(approver.coordinator || '').trim() : '';
    return name ? 'Approve on your phone: open CTM on ' + name + '.' : PAIR_BROWSER_HINT;
  }

  function pairStartUrl() {
    return '/api/auth/desktop-pairing/start';
  }

  function pairCompleteUrl(id) {
    return '/api/auth/desktop-pairing/' + encodeURIComponent(String(id == null ? '' : id)) + '/complete';
  }

  /**
   * The browser summary the phone card shows, as PLAIN words ("Chrome on macOS") — never the raw UA
   * string and never anything the owner must decode. It rides the pairing as `machine_label`
   * (lib/desktop-pairing-api.js `desktopPairingCreate`), because that is the one display field the
   * pending door answers with.
   */
  function pairBrowserLabel(nav) {
    const n = nav || (typeof navigator !== 'undefined' ? navigator : null);
    if (!n) return 'Desktop browser';
    const ua = String(n.userAgent || '');
    const browser = /Edg\//.test(ua) ? 'Edge'
      : /OPR\//.test(ua) ? 'Opera'
        : /Chrome\//.test(ua) ? 'Chrome'
          : /Firefox\//.test(ua) ? 'Firefox'
            : /Safari\//.test(ua) ? 'Safari'
              : 'Browser';
    const platform = (n.userAgentData && n.userAgentData.platform) || n.platform || '';
    const os = /Mac/i.test(platform) ? 'macOS'
      : /Win/i.test(platform) ? 'Windows'
        : /iPhone|iPad/i.test(platform) ? 'iOS'
          : /Android/i.test(platform) ? 'Android'
            : /Linux/i.test(platform) ? 'Linux'
              : '';
    return os ? `${browser} on ${os}` : `${browser} on this computer`;
  }

  /**
   * The page controller. DOM-free: the caller injects `fetchImpl`, `setTimer`/`clearTimer` and an
   * `onState({view, code})` sink. `pause()`/`resume()` are the tab-visibility pair (stop polling while
   * hidden, ask again the moment it is visible); `stop()` is terminal (paired / denied / expired);
   * `begin()` opens a fresh pairing (also what the "Get a new code" button calls).
   */
  function createPairBrowserController(options = {}) {
    const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : null;
    const setTimer = typeof options.setTimer === 'function' ? options.setTimer : ((fn, ms) => setTimeout(fn, ms));
    const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : ((handle) => clearTimeout(handle));
    const pollMs = Number.isFinite(Number(options.pollMs)) ? Math.max(0, Number(options.pollMs)) : PAIR_BROWSER_POLL_MS;
    const onState = typeof options.onState === 'function' ? options.onState : () => {};
    const label = typeof options.label === 'function' ? options.label : () => pairBrowserLabel();
    const debug = typeof options.debug === 'function' ? options.debug : () => {};
    let timer = null;
    let paused = false;
    let done = false;
    let current = null; // { id, code }
    let approver = null; // { phones_live, coordinator } from the start response, or null
    let view = 'working';

    function emit(nextView, code) {
      view = nextView;
      onState({ view: nextView, code: code || '', approver: approver });
    }

    function schedule(delay) {
      if (done || paused) return;
      if (timer !== null) clearTimer(timer);
      timer = setTimer(() => { timer = null; void tick(); }, delay);
    }

    function cancelTimer() {
      if (timer !== null) clearTimer(timer);
      timer = null;
    }

    async function readJson(response) {
      if (!response || typeof response.json !== 'function') return null;
      try { return await response.json(); } catch { return null; /* expected: a non-JSON body is "no answer", never a thrown fault on this page */ }
    }

    function postBody() {
      return JSON.stringify({ machine_label: label() });
    }

    async function begin() {
      done = false;
      paused = false;
      cancelTimer();
      current = null;
      approver = null;
      emit('working');
      let response = null;
      if (fetchImpl) {
        try {
          response = await fetchImpl(pairStartUrl(), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: postBody(),
          });
        } catch (error) {
          debug('pair start did not reach this computer', error);
          response = null;
        }
      }
      const body = await readJson(response);
      const request = body && body.request ? body.request : null;
      if (!response || response.ok !== true || !request || !request.id) {
        // Quietly try again: an unanswerable start is a transport state, not something to show.
        debug('pair start was not accepted', response && response.status);
        schedule(pollMs);
        return;
      }
      current = { id: String(request.id), code: String(request.code || '') };
      approver = body && body.approver && typeof body.approver === 'object' ? body.approver : null;
      // With zero live phones there is nobody to approve with — say how to pair one (and keep
      // polling, so a phone paired in another tab still completes this request) instead of a spinner.
      if (approver && Number(approver.phones_live) === 0) {
        emit('no_phone');
        schedule(pollMs);
        return;
      }
      emit('code', current.code);
      schedule(pollMs);
    }

    /**
     * There is no Touch ID button on this page any more (no presence prompt here), so no
     * caller can raise a presence prompt from here: the code on this page is the one path.
     */

    async function poll() {
      if (!current) { await begin(); return; }
      let response = null;
      if (fetchImpl) {
        try {
          response = await fetchImpl(pairCompleteUrl(current.id), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: postBody(),
          });
        } catch (error) {
          debug('pair poll did not reach this computer', error);
          response = null;
        }
      }
      if (!response) { schedule(pollMs); return; }
      const body = await readJson(response);
      if (response.ok !== true || !body || body.ok !== true) {
        debug('pair poll was not accepted', response.status, body && body.error);
        schedule(pollMs);
        return;
      }
      const state = String(body.state || 'pending');
      if (state === 'approved') { stop(); emit('paired'); return; }
      if (state === 'denied') { stop(); emit('denied'); return; }
      if (state === 'expired') { stop(); emit('expired'); return; }
      schedule(pollMs);
    }

    async function tick() {
      if (done || paused) return;
      await poll();
    }

    function stop() {
      done = true;
      cancelTimer();
    }

    function pause() {
      paused = true;
      cancelTimer();
    }

    function resume() {
      if (done) return;
      paused = false;
      if (timer === null) void tick();
    }

    return {
      begin,
      tick,
      stop,
      pause,
      resume,
      view: () => view,
      hasCode: () => !!current,
    };
  }

  /**
   * Write one view into the page's nodes. The nodes are duck-typed (`textContent` + `hidden`), so a
   * test passes plain objects; the page passes the real elements. This never touches a class list — the
   * atomic parts of the rule are "no red class" and "no error code in the text", and neither exists here.
   */
  function renderPairBrowser(nodes, state) {
    const copy = pairBrowserCopy(state && state.view);
    const n = nodes || {};
    if (n.status) {
      n.status.textContent = copy.status;
      // The one status line is the only place a state speaks; an empty one collapses rather than
      // leaving a hollow box above the code.
      if ('hidden' in n.status) n.status.hidden = !copy.status;
    }
    if (n.code) {
      n.code.textContent = copy.code ? String((state && state.code) || '') : '';
      if ('hidden' in n.code) n.code.hidden = !copy.code;
    }
    if (n.hint) {
      // Name the approving machine when the start response carried it; otherwise the plain hint.
      n.hint.textContent = copy.hint ? pairBrowserApproverLine(state && state.approver) : '';
      if ('hidden' in n.hint) n.hint.hidden = !copy.hint;
    }
    if (n.phoneLink && 'hidden' in n.phoneLink) n.phoneLink.hidden = !copy.phoneLink;
    if (n.continueLink && 'hidden' in n.continueLink) n.continueLink.hidden = !copy.paired;
    if (n.newCode) {
      n.newCode.textContent = copy.retry ? PAIR_BROWSER_NEW_CODE_LABEL : n.newCode.textContent || PAIR_BROWSER_NEW_CODE_LABEL;
      if ('hidden' in n.newCode) n.newCode.hidden = !copy.retry;
    }
    return copy;
  }

  /** The page's own wiring: read the nodes, mount the controller, honour tab visibility. */
  function mountPairBrowserPage(win) {
    const w = win || (typeof window !== 'undefined' ? window : null);
    if (!w || !w.document) return null;
    const doc = w.document;
    const nodes = {
      status: doc.getElementById('pair-status'),
      code: doc.getElementById('pair-code'),
      hint: doc.getElementById('pair-hint'),
      phoneLink: doc.getElementById('pair-phone-link'),
      continueLink: doc.getElementById('pair-continue'),
      newCode: doc.getElementById('pair-new-code'),
    };
    const controller = createPairBrowserController({
      fetchImpl: (url, init) => w.fetch(url, init),
      label: () => pairBrowserLabel(w.navigator),
      debug: (...args) => { w.console?.debug?.('[pair-browser]', ...args); },
      onState: (state) => { renderPairBrowser(nodes, state); },
    });
    if (nodes.newCode && typeof nodes.newCode.addEventListener === 'function') {
      nodes.newCode.addEventListener('click', () => { void controller.begin(); });
    }
    if (typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', () => { if (doc.hidden) controller.pause(); else controller.resume(); });
    }
    void controller.begin();
    return controller;
  }

  // The page's own boot. /pair-browser.html is the only page that carries #pair-status, so this
  // self-mounts there (the script is `defer`, so the DOM is parsed by the time it runs) and is a
  // no-op on any other page the module happens to be loaded on. Node has no `document`, so the unit
  // tests drive the exports directly.
  if (typeof document !== 'undefined' && typeof document.getElementById === 'function'
    && document.getElementById('pair-status')) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => { mountPairBrowserPage(); });
    } else {
      mountPairBrowserPage();
    }
  }

  return {
    PAIR_BROWSER_POLL_MS,
    PAIR_BROWSER_HINT,
    PAIR_BROWSER_CONTINUE_LABEL,
    PAIR_BROWSER_NEW_CODE_LABEL,
    PAIR_BROWSER_NO_PHONE_TEXT,
    PAIR_BROWSER_PHONE_LINK_LABEL,
    PAIR_BROWSER_PHONE_LINK_HREF,
    pairStartUrl,
    pairCompleteUrl,
    pairBrowserCopy,
    pairBrowserLabel,
    pairBrowserApproverLine,
    createPairBrowserController,
    renderPairBrowser,
    mountPairBrowserPage,
  };
});
