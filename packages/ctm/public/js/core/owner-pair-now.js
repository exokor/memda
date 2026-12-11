//@provides: CTM_OWNER_PAIR_POLL_MS, ownerPairStartUrl, ownerPairPresenceApproveUrl, ownerPairCompleteUrl, ownerPairPresenceOf, ownerPairLabel, ctmOwnerPairNow
'use strict';
// The in-page pairing flow — start, then presence-approve, then complete. The module stays on disk, but
// a later design change removed the desktop prompt that used to call
// it, so public/index.html no longer loads this file and no popover, card, toast or banner can reach it.
//
// ONE call, one promise, and the owner gets whichever of the three endings really happened:
//   {ok:true}                                    the browser is paired AND the cookie is set (the caller
//                                                re-sends the refused answer once)
//   {ok:false, fallback:'phone', code, request}  this Mac has no enrolled Secure Enclave key, so the
//                                                owner approves once on their phone; `done` is that wait
//   {ok:false, error:'cancelled'|'busy'|'failed'} Touch ID said no / was busy / the door refused
//
// NO key is touched on load. The only call that can raise a Touch ID prompt is
// POST /:id/presence-approve, and this module reaches it only after POST /start answered with an
// ENROLLED presence key. A missing `presence` block (an older server) reads as available:false, so the
// module falls back to today's phone code instead of guessing.
//
// Dual browser/node, like the other core modules: `function ctmOwnerPairNow(` is the page global and
// `module.exports` is what the tests and the node callers require (public/index.html no longer loads it,
// so the module is exercised directly by tests/owner-pair-now.test.js). Everything the flow needs —
// fetch, the two timers, the clock — is injectable, so the whole flow is driven without a browser or
// jsdom.
//
// `ownerPairLabel` is a deliberate COPY of public/js/pair-browser.js's `pairBrowserLabel`: that file is
// loaded ONLY by the pairing page (its script list is pinned by tests/desktop-pairing-ui.test.js), so it
// is not on this page and cannot be reached from here. The two must stay word-for-word in step.
//
// The doors this talks to (lib/desktop-pairing-api.js)
//   POST /api/auth/desktop-pairing/start                 {machine_label} -> {ok, request, presence?}
//   POST /api/auth/desktop-pairing/:id/presence-approve   {}             -> {ok, state} | 4xx/5xx {error}
//   POST /api/auth/desktop-pairing/:id/complete           {machine_label} -> {ok, state}

const CTM_OWNER_PAIR_POLL_MS = 2000;

function ownerPairStartUrl() {
  return '/api/auth/desktop-pairing/start';
}

function ownerPairPresenceApproveUrl(id) {
  return '/api/auth/desktop-pairing/' + encodeURIComponent(String(id == null ? '' : id)) + '/presence-approve';
}

function ownerPairCompleteUrl(id) {
  return '/api/auth/desktop-pairing/' + encodeURIComponent(String(id == null ? '' : id)) + '/complete';
}

function _opnText(value) {
  return value === null || value === undefined ? '' : String(value);
}

function _opnNoop() {}

/**
 * The browser summary the phone card shows, as PLAIN words ("Chrome on macOS") — never the raw UA
 * string. Word-for-word the same as public/js/pair-browser.js's `pairBrowserLabel`.
 */
function ownerPairLabel(nav) {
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
 * The start answer's `presence` block, normalised. A missing block, or one that does not say
 * `available: true`, reads as `{available:false, enrolled:false}` — the direction that never touches a
 * key the machine may not have.
 */
function ownerPairPresenceOf(body) {
  const raw = body && typeof body === 'object' && body.presence && typeof body.presence === 'object'
    ? body.presence
    : null;
  if (!raw) return { available: false, enrolled: false, reason: '' };
  const available = raw.available === true;
  return { available: available, enrolled: available && raw.enrolled === true, reason: _opnText(raw.reason).trim() };
}

/** `request.expires_at`, as a ms epoch — a number or an ISO string both read; anything else is 0. */
function _opnExpiresAt(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(_opnText(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Pair this Mac in-page. Resolves with one of the three endings above; never rejects. `onStage`
 * receives 'starting', then 'touch-id' → 'finishing', or 'waiting-phone'.
 */
function ctmOwnerPairNow(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const fetchImpl = typeof opts.fetchImpl === 'function'
    ? opts.fetchImpl
    : (typeof fetch === 'function' ? fetch : null);
  const onStage = typeof opts.onStage === 'function' ? opts.onStage : _opnNoop;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const setTimer = typeof opts.setTimer === 'function' ? opts.setTimer : (fn, ms) => setTimeout(fn, ms);
  const clearTimer = typeof opts.clearTimer === 'function' ? opts.clearTimer : (handle) => clearTimeout(handle);
  const pollMs = Number.isFinite(Number(opts.pollMs)) ? Math.max(0, Number(opts.pollMs)) : CTM_OWNER_PAIR_POLL_MS;
  const label = typeof opts.machineLabel === 'string' && opts.machineLabel.trim()
    ? opts.machineLabel.trim()
    : ownerPairLabel(opts.navigator);

  async function postJson(url, payload) {
    if (!fetchImpl) return { response: null, body: null };
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
      });
      let body = null;
      try { body = await response.json(); } catch { body = null; /* expected: a non-JSON body is "no answer", never a fault the owner must see */ }
      return { response: response, body: body };
    } catch (error) {
      // expected: an unreachable door is a transport state — the caller decides (phone fallback / failed).
      return { response: null, body: null };
    }
  }

  /** One `POST /complete`. A refused or unreadable answer is 'pending': keep asking, never surface it. */
  async function completeOnce(id) {
    const answer = await postJson(ownerPairCompleteUrl(id), { machine_label: label });
    const accepted = Boolean(answer.response && answer.response.ok === true && answer.body && answer.body.ok === true);
    const state = _opnText(answer.body && answer.body.state).trim() || 'pending';
    return { ok: accepted && state === 'approved', state: accepted ? state : 'pending' };
  }

  /** The phone fallback: show the code, then ask /complete every `pollMs` until it settles. */
  function waitForPhone(request) {
    onStage('waiting-phone');
    const expiresAt = _opnExpiresAt(request.expires_at);
    const done = new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (state) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimer(timer);
        resolve({ ok: state === 'approved', state: state });
      };
      const tick = async () => {
        if (settled) return;
        if (expiresAt > 0 && Number(now()) >= expiresAt) { finish('expired'); return; }
        const result = await completeOnce(request.id);
        if (settled) return;
        if (result.state === 'approved' || result.state === 'denied' || result.state === 'expired') {
          finish(result.state);
          return;
        }
        timer = setTimer(() => { timer = null; void tick(); }, pollMs);
      };
      void tick();
    });
    return { ok: false, fallback: 'phone', code: _opnText(request.code).trim(), request: request, done: done };
  }

  return (async function run() {
    onStage('starting');
    const started = await postJson(ownerPairStartUrl(), { machine_label: label });
    const request = started.body && started.body.request && typeof started.body.request === 'object'
      ? started.body.request
      : null;
    if (!started.response || started.response.ok !== true || !started.body || started.body.ok !== true
      || !request || !request.id) {
      return { ok: false, error: 'failed' };
    }
    const presence = ownerPairPresenceOf(started.body);
    // Not enrolled (or an older server that has no presence block at all): the one-time phone approval
    // is the only way, and no key is ever touched.
    if (!presence.available || !presence.enrolled) return waitForPhone(request);

    onStage('touch-id');
    const approval = await postJson(ownerPairPresenceApproveUrl(request.id), {});
    const approved = Boolean(approval.response && approval.response.ok === true && approval.body && approval.body.ok === true);
    if (!approved) {
      const reason = _opnText(approval.body && approval.body.error).trim();
      if (reason === 'presence_cancelled') return { ok: false, error: 'cancelled' };
      if (reason === 'presence_busy') return { ok: false, error: 'busy' };
      // presence_unavailable / presence_not_enrolled / a coordinator code / a transport fault: the phone
      // approval still works, so take it rather than leaving the owner with nothing.
      return waitForPhone(request);
    }

    onStage('finishing');
    // The cookie is set by THIS door (not by presence-approve), so the pairing is not done until it lands.
    const first = await completeOnce(request.id);
    if (first.ok) return { ok: true };
    if (first.state === 'denied' || first.state === 'expired') return { ok: false, error: 'failed' };
    return waitForPhone(request);
  })();
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    CTM_OWNER_PAIR_POLL_MS,
    ownerPairStartUrl,
    ownerPairPresenceApproveUrl,
    ownerPairCompleteUrl,
    ownerPairPresenceOf,
    ownerPairLabel,
    ctmOwnerPairNow,
  };
}
