'use strict';
/*
 * claim-recovery.js — /m/claim's identity-first entry and its single pending-pairing request owner.
 *
 * Replaces an earlier entry whose identity-first ordering and single-owner polling were not
 * guaranteed: a stale-URL visit could open a duplicate pairing request beside an already
 * signed-in phone, and one transient poll failure could end automatic progress with no timer left.
 *
 * Invariants this module is required to keep:
 *   - identity first: an authenticated identity wins over a saved pending request, and health is
 *     secondary display data only — it can never decide a phase or a navigation;
 *   - one owner: at most one in-flight fetch and one timer, fenced by `generation`, so a promise
 *     that settles after expiry/rejection/dispose can neither navigate nor mutate storage;
 *   - server truth: only the server's own `status`/`expires_at`, or its definitive
 *     `pairing_request_not_found`, end a request. A browser wall clock (skewed hours either way) is a
 *     display hint, never proof of expiry;
 *   - no automatic create: the pairing POST happens for the ?auto=1 entry (after a definitive
 *     identity answer) or for an explicit tap, and is marked BEFORE it is sent. No timer and no
 *     event can reach it;
 *   - no silent fallback: a missing shared asset refuses to build a controller at all.
 *
 * UMD: CommonJS `require()` for the executable module (tests, adapters), `window.CTMClaimRecovery`
 * in the browser where the shared globals — and /m/reconnect-policy.js — are already loaded.
 */
(function initCtmClaimRecovery(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../js/auth-recovery-policy'),
      require('../js/auth-recovery-trace'),
      require('./reconnect-policy'),
    );
  } else if (root) {
    root.CTMClaimRecovery = factory(
      root.CTMAuthRecoveryPolicy || null,
      root.CTMAuthRecoveryTrace || null,
      root.CtmReconnectPolicy || null,
    );
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildClaimRecovery(policy, traceApi, reconnect) {
  'use strict';

  const IDENTITY_PATH = '/api/auth/me';
  const HEALTH_PATH = '/api/phone/health';
  const PAIRING_PATH = '/api/auth/pairing-requests';
  const OWNER_LOGIN_PATH = '/owner-login.html';
  const DASHBOARD_PATH = '/m/#status';

  const PAIRING_STORAGE_KEY = 'ctm.mobile.pendingPairingRequest';
  const POLL_INTERVAL_MS = 2000;
  // The existing pairing-request TTL (lib/mobile-auth-store.js:15) is the conservative automatic
  // retry budget used when the server sends no usable `Date`: it can only ever shorten automatic
  // retrying, and it never claims the server extended anything.
  const DEFAULT_RETRY_BUDGET_MS = 10 * 60 * 1000;
  const RETRY_BASE_MS = 1000;
  const RETRY_CAP_MS = 60_000;
  // setTimeout's own 32-bit ceiling. A Retry-After beyond it is never handed to a timer (browsers
  // clamp it and would turn the retry into a ~1 ms request loop), so it pauses deliberately instead.
  const MAX_TIMER_MS = 2_147_483_647;
  // readRetryAfter sentinel: the server asked for a wait too large to be timer-safe.
  const RETRY_AFTER_TOO_LARGE = -1;
  const REQUEST_BODY = JSON.stringify({ label: '', scopes: ['read', 'respond'] });
  // Terminal codes that are owner-routed: every `owner_*` code plus the one explicit sign-out.
  const OWNER_ROUTED_CODES = new Set(['signed_out']);
  const POLL_STATUSES = new Set(['pending', 'approved', 'rejected', 'expired']);
  // The poll route's one definitive
  // "this computer has no such request" answer. 404 + exactly this body code — and nothing else,
  // not any other 404, not a 4xx generally — ends the request; everything else stays transient.
  const GONE_ERROR = 'pairing_request_not_found';

  const PHASES = new Set([
    'checking', 'connected', 'unpaired', 'pending', 'retrying',
    'denied', 'retry-paused', 'expired', 'rejected', 'gone', 'explicit-claim', 'disposed',
  ]);
  const ACTIONS = new Set(['none', 'request-pairing', 'retry', 'request-again', 'open-dashboard', 'open-phone-url']);

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  // A laptop browser enters this page at ?return_to=%2F. The device noun is then
  // "browser" instead of "phone", so desktop copy never calls the visitor a phone; the approval
  // location is never "the Mac" in either mode — the coordinator today is not a Mac.
  function deviceNounFromSearch(search) {
    try {
      return new URLSearchParams(String(search || '')).get('return_to') === '/' ? 'browser' : 'phone';
    } catch { return 'phone'; }
  }

  function isOwnerRouted(code) {
    if (typeof code !== 'string' || !code) return false;
    return OWNER_ROUTED_CODES.has(code) || code.startsWith('owner_');
  }

  function defaultMonotonic() {
    return typeof performance === 'object' && performance && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  }

  function usableStorage(candidate) {
    if (!candidate || typeof candidate !== 'object') return null;
    if (typeof candidate.getItem !== 'function' || typeof candidate.setItem !== 'function') return null;
    return candidate;
  }

  // Reading the storage PROPERTY itself can throw (a blocked/fenced Web Storage object), so every
  // acquisition is guarded: an unavailable store degrades to this controller's memory, never to a
  // dead page.
  function safeStorage(candidate) {
    try { return usableStorage(candidate); } catch { return null; }
  }

  function friendlyError(err) {
    const message = err && err.message ? String(err.message) : 'Pairing failed';
    // The rotation code contains "origin", so it is matched BEFORE the generic origin/rpId test,
    // which would otherwise paint a "create a new QR" dead end over it.
    if (message === 'phone_origin_rotation_required') {
      return 'This device already has a CTM passkey for another URL. Open that URL, or revoke the old pairing in CTM Settings, then pair again.';
    }
    if (/rpid|rp[ _-]?id|origin|related origins/i.test(message)) {
      return 'Pairing origin did not match this tunnel URL. Refresh the setup page on the coordinator, create a new QR from the active tunnel URL, and try again.';
    }
    return message;
  }

  // A rotation refusal from begin-passkey may name the URL this device is already paired at (the
  // server sets `stable_origin` only for an origin this box still serves, e.g. its phone alias).
  // Only an https origin is followed, and only to its /m/ page.
  function phoneUrlFromError(err) {
    try {
      const url = new URL(String((err && err.stableOrigin) || ''));
      return url.protocol === 'https:' ? url.origin + '/m/' : '';
    } catch { return ''; } /* expected: a missing or malformed origin offers Retry instead */
  }

  // The failed explicit claim's view; it records the paired URL (or '') on `link` for openPhoneUrl.
  function explicitClaimFailureView(err, device, link) {
    const phoneUrl = err && err.message === 'phone_origin_rotation_required' ? phoneUrlFromError(err) : '';
    link.phoneUrl = phoneUrl;
    if (phoneUrl) {
      const host = new URL(phoneUrl).host;
      return {
        phase: 'explicit-claim',
        status: 'This ' + device + ' is already paired with CTM at ' + host + '.',
        summary: 'Open ' + host + ' on this ' + device + ' to continue. No new pairing is needed.',
        action: 'open-phone-url',
      };
    }
    return {
      phase: 'explicit-claim',
      status: friendlyError(err),
      summary: 'This pairing link could not be started on this ' + device + '. Tap Retry, or open the complete pairing link from CTM Settings again.',
      action: 'retry',
    };
  }

  // The one terminal answer that is NOT an expiry — the computer has no record of this
  // request, so no later poll of it can ever succeed. The copy keeps the code in front of the
  // owner (continuity) and points at the only remaining move: an explicit Request Again tap.
  // Nothing here creates a request; a tap is what reaches the one create POST.
  function goneView(target, device) {
    const noun = device === 'browser' ? 'browser' : 'phone';
    const code = target && target.code ? String(target.code) : '';
    return {
      phase: 'gone',
      status: 'This computer no longer has this pairing request.',
      summary: (code ? 'Code ' + code + ' can no longer be approved. ' : '')
        + 'The ' + noun + ' address may now open a different computer, or the request was cleared. '
        + 'Tap Request Again to show a new code on your computer.',
      action: 'request-again',
    };
  }

  // A desktop browser enters pairing at
  // /m/claim.html?return_to=%2F. The approval moves it to the one-time claim link, and claim.html's
  // dashboardUrl() reads return_to from THAT page, so carry exactly `return_to=/` onto it (nothing
  // else, and only when the current page has exactly that value) or the desktop lands on /m/.
  function withDesktopReturn(destination, search) {
    if (!destination) return destination;
    let wanted = '';
    try { wanted = new URLSearchParams(String(search || '')).get('return_to') || ''; } catch { return destination; }
    if (wanted !== '/') return destination;
    try {
      const url = new URL(destination);
      url.searchParams.set('return_to', '/');
      return url.toString();
    } catch { return destination; }
  }

  function createController(deps) {
    const d = isPlainObject(deps) ? deps : {};
    if (!policy || typeof policy.classifyIdentityResponse !== 'function') {
      throw new Error('claim_recovery_missing_asset:auth-recovery-policy');
    }
    if (!reconnect || typeof reconnect.wsReconnectDelayMs !== 'function') {
      throw new Error('claim_recovery_missing_asset:reconnect-policy');
    }
    if (typeof d.fetch !== 'function') throw new Error('claim_recovery_missing_dependency:fetch');
    if (!d.location || typeof d.location !== 'object') throw new Error('claim_recovery_missing_dependency:location');
    if (typeof d.render !== 'function') throw new Error('claim_recovery_missing_dependency:render');
    if (typeof d.beginExplicitClaim !== 'function') throw new Error('claim_recovery_missing_dependency:beginExplicitClaim');
    if (typeof d.setTimeout !== 'function') throw new Error('claim_recovery_missing_dependency:setTimeout');
    if (typeof d.clearTimeout !== 'function') throw new Error('claim_recovery_missing_dependency:clearTimeout');

    const trace = (d.trace && typeof d.trace.record === 'function')
      ? d.trace
      : (traceApi && typeof traceApi.createRecoveryTrace === 'function'
        ? traceApi.createRecoveryTrace({ storage: safeStorage(d.storage) })
        : null);
    if (!trace) throw new Error('claim_recovery_missing_asset:auth-recovery-trace');

    const fetchImpl = d.fetch;
    const location = d.location, device = deviceNounFromSearch(location.search); // browser|phone
    const doc = d.document || null;
    const storage = safeStorage(d.storage);
    const render = d.render;
    const beginExplicitClaim = d.beginExplicitClaim;
    const monotonicNow = typeof d.monotonicNow === 'function' ? d.monotonicNow : defaultMonotonic;
    const setTimer = d.setTimeout;
    const clearTimer = d.clearTimeout;
    const random = typeof d.random === 'function' ? d.random : Math.random;

    let generation = 0;
    let disposed = false;
    let phase = 'checking';
    let inflight = null;
    let timer = null;
    let request = null;
    let explicitClaim = null;
    let explicitBeginInflight = false;
    let autoStart = false;
    let entryReason = '';
    let createAttempted = false;
    let retryAttempt = 0;
    let budgetDeadlineMono = 0;
    // The server's own "not before" instant, on the monotonic clock. It is never shortened by the
    // budget: a timer that reaches the budget boundary pauses instead of fetching early.
    let retryNotBeforeMono = 0;
    let pendingRetryAfterMs = 0;
    let health = null;
    let assetVersion = '';
    let view = { status: '', summary: '', action: 'none' };
    const listeners = [];

    function origin() {
      if (typeof location.origin === 'string' && location.origin) return location.origin;
      const protocol = typeof location.protocol === 'string' ? location.protocol : 'https:';
      return protocol + '//' + String(location.host || '');
    }

    function stale(gen) {
      return disposed || gen !== generation;
    }

    // The pairing secret, the approval code and any URL stay out of this call by construction: the
    // trace only ever sees the allowlisted vocabulary plus the current asset/instance identity.
    function note(event, extra) {
      try {
        trace.record(Object.assign({
          event,
          phase: 'claim',
          generation,
          assetVersion: assetVersion || undefined,
        }, extra || {}));
      } catch { /* expected: a diagnostic must never change auth behavior */ }
    }

    function readAssetVersion() {
      try {
        if (!doc || typeof doc.querySelector !== 'function') return '';
        const meta = doc.querySelector('meta[name="ctm-mobile-asset-version"]');
        const content = meta && typeof meta.getAttribute === 'function' ? meta.getAttribute('content') : '';
        return typeof content === 'string' && content && content.indexOf('__CTM_') !== 0 ? content : '';
      } catch { return ''; }
    }

    // Sanitized recovery evidence, straight from the bounded trace: allowlisted fields only, no
    // secret/code/url can reach it because none is ever recorded.
    function traceLines() {
      let entries = [];
      try { entries = trace.read() || []; } catch { entries = []; }
      const lines = [];
      for (const entry of entries.slice(-3)) {
        const parts = [String(entry.event || '')];
        if (entry.status) parts.push('status=' + entry.status);
        if (entry.code) parts.push('code=' + entry.code);
        if (entry.authenticated) parts.push('authenticated');
        if (entry.source) parts.push('source=' + entry.source);
        if (entry.assetVersion) parts.push('asset=' + entry.assetVersion);
        if (entry.lastKnownInstanceId) parts.push('instance=' + entry.lastKnownInstanceId);
        lines.push(parts.join(' '));
      }
      return lines;
    }

    function connectionDetails() {
      const blocks = [];
      if (health) blocks.push(health);
      const lines = traceLines();
      if (lines.length) blocks.push('Recent recovery: ' + lines.join(' | '));
      if (!blocks.length) return null;
      return { label: 'Connection details', value: blocks.join('\n') };
    }

    function paint(next) {
      const target = isPlainObject(next) ? next : {};
      const nextPhase = PHASES.has(target.phase) ? target.phase : phase;
      if (disposed && nextPhase !== 'disposed') return;
      phase = nextPhase;
      view = {
        status: typeof target.status === 'string' ? target.status : '',
        summary: typeof target.summary === 'string' ? target.summary : '',
        action: ACTIONS.has(target.action) ? target.action : 'none',
      };
      render({
        phase,
        status: view.status,
        summary: view.summary,
        action: view.action,
        // An action is only ever offered when the caller enabled it explicitly.
        actionEnabled: target.actionEnabled !== false && view.action !== 'none',
        details: connectionDetails(),
        // A details-only refresh (a late health/instance answer) is flagged so the page can apply
        // the details without rewriting a status the passkey ceremony owns.
        detailsOnly: target.detailsOnly === true,
      });
    }

    function repaint() {
      // Marked details-only: a late health/instance refresh must never rewrite a status the passkey
      // ceremony owns. claim.html applies the details and ignores the rest.
      paint({
        phase,
        status: view.status,
        summary: view.summary,
        action: view.action,
        actionEnabled: view.action !== 'none',
        detailsOnly: true,
      });
    }

    function readVisible() {
      try {
        const state = doc && doc.visibilityState;
        if (typeof state === 'string') return state !== 'hidden';
      } catch { /* expected: an unreadable document is treated as visible */ }
      return true;
    }

    function readOnline() {
      try {
        const nav = (doc && doc.defaultView && doc.defaultView.navigator)
          || (typeof navigator !== 'undefined' ? navigator : null);
        if (nav && typeof nav.onLine === 'boolean') return nav.onLine;
      } catch { /* expected: an unreadable navigator is treated as online */ }
      return true;
    }

    function isAwake() {
      return readVisible() && readOnline();
    }

    function navigate(url, replace) {
      try {
        if (replace && typeof location.replace === 'function') { location.replace(url); return; }
        if (typeof location.assign === 'function') { location.assign(url); return; }
        if (typeof location.replace === 'function') { location.replace(url); return; }
      } catch { /* expected: a refused navigation must not break the controller */ }
      try { location.href = url; } catch { /* expected: same refused-navigation guard */ }
    }

    // Same-origin validation of a server-provided destination. A claim URL is the only thing the
    // page will navigate to on approval, and it must stay on this CTM origin.
    function sameOriginUrl(value) {
      if (typeof value !== 'string' || !value) return '';
      try {
        const url = new URL(value, origin());
        if (url.origin !== origin()) return '';
        if (url.username || url.password) return '';
        return url.toString();
      } catch { return ''; }
    }

    function cancelTimer() {
      if (timer === null) return;
      try { clearTimer(timer); } catch { /* expected: a cancelled timer is already inert */ }
      timer = null;
    }

    function readDateHeader(res) {
      try {
        const headers = res && res.headers;
        if (!headers || typeof headers.get !== 'function') return 0;
        const parsed = Date.parse(String(headers.get('date') || ''));
        return Number.isFinite(parsed) ? parsed : 0;
      } catch { return 0; }
    }

    // Retry-After in either legal form (delta-seconds or HTTP-date). 0 means "the server said
    // nothing / said something unusable", so the caller keeps the shared jitter policy; the
    // RETRY_AFTER_TOO_LARGE sentinel means "wait longer than a timer can hold", which pauses rather
    // than scheduling a clamped, too-early fetch.
    function readRetryAfter(res) {
      try {
        const headers = res && res.headers;
        if (!headers || typeof headers.get !== 'function') return 0;
        const raw = String(headers.get('retry-after') || '').trim();
        if (!raw) return 0;
        if (/^\d+(\.\d+)?$/.test(raw)) {
          const seconds = Number(raw);
          if (!Number.isFinite(seconds) || seconds < 0) return 0;
          const ms = Math.ceil(seconds * 1000);
          if (!Number.isFinite(ms)) return RETRY_AFTER_TOO_LARGE;
          return ms > MAX_TIMER_MS ? RETRY_AFTER_TOO_LARGE : ms;
        }
        const at = Date.parse(raw);
        if (!Number.isFinite(at)) return 0;
        // An HTTP-date is absolute: it is compared with the response's own Date, never with the
        // phone's (possibly hours off) wall clock. Without a usable Date it is ignored.
        const serverDate = readDateHeader(res);
        if (!serverDate) return 0;
        const delta = at - serverDate;
        if (!Number.isFinite(delta) || delta <= 0) return 0;
        return delta > MAX_TIMER_MS ? RETRY_AFTER_TOO_LARGE : delta;
      } catch { return 0; }
    }

    // Applies a pending Retry-After reading to the monotonic floor. Returns false when the value is
    // timer-unsafe, so the caller pauses instead of scheduling.
    function applyRetryAfterFloor() {
      const after = Number(pendingRetryAfterMs) || 0;
      pendingRetryAfterMs = 0;
      if (after === RETRY_AFTER_TOO_LARGE) return false;
      retryNotBeforeMono = monotonicNow() + Math.max(0, after);
      return true;
    }

    // Shared capped jitter respects the server's not-before time. The timer checks the
    // monotonic budget before fetching and pauses when that budget has expired.
    function retryDelay() {
      const jitter = reconnect.wsReconnectDelayMs(retryAttempt, RETRY_BASE_MS, RETRY_CAP_MS, random);
      return Math.max(jitter, Math.max(0, retryNotBeforeMono - monotonicNow()));
    }

    // The one automatic-retry timer: it re-checks generation, visibility/online and the budget
    // immediately before the fetch, so a timer that reaches the budget boundary transitions to
    // `retry-paused` WITHOUT issuing a request.
    function armRetryTimer(run, delayMs, pausedView) {
      cancelTimer();
      if (disposed || !isAwake()) return;
      if (monotonicNow() >= budgetDeadlineMono) { paint(pausedView()); return; }
      const gen = generation;
      const wait = Math.max(Number(delayMs) || 0, Math.max(0, retryNotBeforeMono - monotonicNow()));
      timer = setTimer(() => {
        timer = null;
        if (disposed || gen !== generation || !isAwake()) return;
        // The server's not-before and the client budget are both re-checked here, so a clamped timer
        // can never turn into an early fetch or a 1 ms loop.
        if (monotonicNow() < retryNotBeforeMono) { paint(pausedView()); return; }
        if (monotonicNow() >= budgetDeadlineMono) { paint(pausedView()); return; }
        run();
      }, Math.min(wait, MAX_TIMER_MS));
    }

    // Instance identity may only come from the last AUTHENTICATED observation (a manifest/WS hello
    // recorded by this tab, here read back from the bounded trace). Anonymous endpoints — health
    // included — are not identity authority, so an unknown instance stays null.
    function lastAuthenticatedInstance() {
      let entries = [];
      try { entries = trace.read() || []; } catch { return null; }
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (entry && entry.authenticated === true && entry.lastKnownInstanceId) return entry.lastKnownInstanceId;
      }
      return null;
    }

    function normalizeRequest(candidate, fallback) {
      const source = isPlainObject(candidate) ? candidate : {};
      const base = isPlainObject(fallback) ? fallback : {};
      const id = typeof source.id === 'string' && source.id ? source.id : String(base.id || '');
      return {
        id,
        secret: typeof base.secret === 'string' ? base.secret : '',
        code: typeof source.code === 'string' && source.code ? source.code : String(base.code || ''),
        origin: typeof source.origin === 'string' && source.origin ? source.origin : (base.origin || origin()),
        expires_at: Number(source.expires_at) || Number(base.expires_at) || 0,
      };
    }

    function readStoredRequest() {
      let raw = null;
      try { raw = storage ? storage.getItem(PAIRING_STORAGE_KEY) : null; } catch { note('storage-unavailable'); return null; }
      if (!raw) return null;
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { return null; }
      if (!isPlainObject(parsed)) return null;
      const id = typeof parsed.id === 'string' ? parsed.id : '';
      const secret = typeof parsed.secret === 'string' ? parsed.secret : '';
      if (!id || !secret) return null;
      // Matching origin only, and NO local-expiry test: the browser wall clock is a hint, so a
      // skewed phone clock can never make this page replace a request the server still holds.
      if (parsed.origin !== origin()) return null;
      return normalizeRequest(parsed, parsed);
    }

    function storeRequest(next) {
      request = next;
      if (!storage) return;
      try {
        storage.setItem(PAIRING_STORAGE_KEY, JSON.stringify({
          id: next.id,
          secret: next.secret,
          code: next.code || '',
          origin: next.origin || origin(),
          expires_at: Number(next.expires_at) || 0,
        }));
      } catch { note('storage-unavailable'); }
    }

    function clearStoredRequest() {
      request = null;
      if (!storage) return;
      try { storage.removeItem(PAIRING_STORAGE_KEY); } catch { note('storage-unavailable'); }
    }

    // A terminal request state ends the whole lifecycle: timer cancelled, in-flight promises
    // fenced by the advanced generation, local record cleared.
    function stopRequest() {
      clearStoredRequest();
      cancelTimer();
      generation += 1;
      inflight = null;
      retryAttempt = 0;
      retryNotBeforeMono = 0;
      pendingRetryAfterMs = 0;
    }

    function approvalSummary(target) {
      const code = target && target.code ? String(target.code) : 'pending';
      return 'Approval code: ' + code + '. Approve this code on your computer. Leave this page open: it continues automatically after approval.';
    }

    function pendingView(target) {
      return { phase: 'pending', status: 'Waiting for approval...', summary: approvalSummary(target), action: 'none' };
    }

    // Every transient/paused view keeps the SAME request in front of the owner: the approval code
    // (never the request secret) plus the retry copy, so an interruption never looks like a new code.
    function continuitySummary(target, tail) {
      const code = target && target.code ? String(target.code) : '';
      return code ? approvalSummary(target) + ' ' + tail : tail;
    }

    function interruptedView(target) {
      return {
        phase: 'retrying',
        status: 'Connection interrupted. Your approval request is saved.',
        summary: continuitySummary(target, 'Retrying the same request automatically — no new approval code is created.'),
        action: 'retry',
      };
    }

    function waitingForPhoneView(target) {
      return {
        phase: 'retrying',
        status: 'Connection interrupted. Your approval request is saved.',
        summary: continuitySummary(target, 'Waiting for this ' + device + ' to come back online — the pairing request in CTM is unchanged.'),
        action: 'retry',
      };
    }

    function retryPausedView(target) {
      return {
        phase: 'retry-paused',
        status: 'Connection interrupted. Your approval request is saved.',
        summary: continuitySummary(target, 'Automatic retries are paused. Tap Retry to check CTM again — no new approval code is created.'),
        action: 'retry',
      };
    }

    // ── secondary information: health is display-only ───────────────────────────────────────────
    async function loadHealth() {
      const gen = generation;
      let status = 0;
      let payload = null;
      try {
        const res = await fetchImpl(HEALTH_PATH, { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } });
        status = Number(res && res.status) || 0;
        try { payload = await res.json(); } catch { payload = null; }
      } catch { payload = null; }
      if (stale(gen)) return;
      if (status < 200 || status >= 300 || !isPlainObject(payload) || payload.ok === false) {
        health = null;
      } else {
        const parts = [String(payload.title || 'Phone access')];
        if (payload.current_origin) parts.push(String(payload.current_origin));
        if (payload.message) parts.push(String(payload.message));
        health = parts.join(' - ');
      }
      // A repaint must never take over a UI the passkey ceremony owns: the page keeps its own
      // ready status and only folds the new details in.
      repaint();
    }

    // ── identity ───────────────────────────────────────────────────────────────────────────────
    async function readIdentity() {
      const gen = generation;
      let status = 0;
      let payload = null;
      let failed = false;
      try {
        const res = await fetchImpl(IDENTITY_PATH, { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } });
        status = Number(res && res.status) || 0;
        pendingRetryAfterMs = readRetryAfter(res);
        try { payload = await res.json(); } catch { payload = null; }
      } catch { failed = true; }
      if (stale(gen)) return null;
      if (failed) {
        note('identity', { status: 0, code: 'auth_unavailable' });
        return { kind: 'retry', code: 'auth_unavailable' };
      }
      const verdict = policy.classifyIdentityResponse({ status, payload });
      note('identity', {
        status,
        code: verdict.code,
        authenticated: verdict.kind === 'authenticated',
        source: isPlainObject(payload) && isPlainObject(payload.auth) ? payload.auth.source : '',
        lastKnownInstanceId: lastAuthenticatedInstance(),
      });
      return verdict;
    }

    async function verifyIdentity() {
      if (disposed || inflight) return;
      const gen = generation;
      const token = {};
      inflight = token;
      const verdict = await readIdentity();
      if (inflight === token) inflight = null;
      if (stale(gen) || !verdict) return;
      applyIdentityVerdict(verdict);
    }

    // A wake (online / visible / pageshow) and the identity-retry timer both come through here:
    // cancel the pending timer first, then one single-flight identity read. An owner terminal code
    // is resolved BEFORE any saved device request, so an owner session can never resume a device
    // approval. An authenticated identity beats a saved pending request; otherwise the SAME request
    // resumes polling. This path never sends a create.
    async function wakeVerify() {
      cancelTimer();
      if (disposed || inflight) return;
      const gen = generation;
      const token = {};
      inflight = token;
      note('automatic-recovery', { status: 0 });
      const verdict = await readIdentity();
      if (inflight === token) inflight = null;
      if (stale(gen) || !verdict) return;
      if (verdict.kind === 'authenticated') { onAuthenticated(); return; }
      if (verdict.kind === 'denied') { onDenied(); return; }
      if (verdict.kind === 'terminal' && isOwnerRouted(verdict.code)) { onOwnerRouted(); return; }
      const stored = request || readStoredRequest();
      if (stored) { resumeRequest(stored); return; }
      if (entryReason === 'ip_locked') { showLocked(); return; }
      // An event wake (and the automatic identity retry) NEVER creates a pairing request: only the
      // ?auto=1 entry itself — through applyIdentityVerdict — or an explicit Request Again may.
      if (verdict.kind === 'missing' || verdict.kind === 'terminal') {
        showUnpairedIntro(createAttempted);
        return;
      }
      onTransientIdentity();
    }

    function applyIdentityVerdict(verdict) {
      if (verdict.kind === 'authenticated') return onAuthenticated();
      if (verdict.kind === 'denied') return onDenied(verdict);
      if (verdict.kind === 'terminal' && isOwnerRouted(verdict.code)) return onOwnerRouted();
      if (verdict.kind === 'missing' || verdict.kind === 'terminal') return onDefinitiveIdentity(verdict.code);
      return onTransientIdentity();
    }

    function onAuthenticated() {
      cancelTimer();
      // The saved pending request is obsolete once this phone is authenticated; nothing else local
      // is touched (no markPairingCompleted, no evicted session snapshot).
      clearStoredRequest();
      note('navigate', { status: 0 });
      paint({ phase: 'connected', status: 'Already signed in on this ' + device + '. Opening the dashboard...', summary: '', action: 'none' });
      if (typeof d.enterDashboard === 'function') d.enterDashboard();
      else navigate(origin() + DASHBOARD_PATH);
    }

    function onDenied(verdict) {
      cancelTimer();
      // A local proxy/Origin refusal names its own cause and carries the server's
      // one-line `message`. Show it instead of the generic sentence when it is present; an ordinary
      // denial (no `hint`) keeps exactly the previous copy.
      const serverMessage = verdict && verdict.hint && typeof verdict.message === 'string' && verdict.message
        ? verdict.message : '';
      paint({
        phase: 'denied',
        status: 'CTM did not allow this request from this ' + device + '.',
        summary: serverMessage || 'Nothing was removed from this ' + device + ' and no pairing request was created. Retry, or open the mobile dashboard.',
        action: 'retry',
      });
    }

    function onOwnerRouted() {
      cancelTimer();
      paint({
        phase: 'denied',
        status: 'This CTM URL is signed in to the owner account.',
        summary: 'Owner sessions are not device pairings. Continue on the owner sign-in page — this ' + device + ' will not create a device pairing for an owner session.',
        action: 'none',
      });
      navigate(origin() + OWNER_LOGIN_PATH);
    }

    function onTransientIdentity() {
      if (!applyRetryAfterFloor()) { cancelTimer(); paint(identityPausedView()); return; }
      paint({
        phase: 'retrying',
        status: 'Could not confirm this ' + device + ' right now.',
        summary: 'CTM is unreachable. Nothing was changed on this ' + device + ' — the same check is retried automatically.',
        action: 'retry',
      });
      scheduleIdentityRetry();
    }

    function identityPausedView() {
      return {
        phase: 'retry-paused',
        status: 'Could not confirm this ' + device + ' right now.',
        summary: 'Automatic retries are paused. Tap Retry to check again — nothing was changed on this ' + device + '.',
        action: 'retry',
      };
    }

    function scheduleIdentityRetry() {
      if (disposed) return;
      retryAttempt += 1;
      note('retry-scheduled', { status: 0 });
      // The retry re-runs the identity check only; a create stays reachable solely through the
      // ?auto=1 entry (after a definitive identity answer) or an explicit tap.
      armRetryTimer(() => { void wakeVerify(); }, retryDelay(), identityPausedView);
    }

    function showLocked() {
      cancelTimer();
      paint({
        phase: 'denied',
        status: 'Access is temporarily locked after repeated failed token checks. Wait briefly, then open the dashboard again.',
        summary: 'Your existing device pairing was not removed. If the tunnel asks you to sign in, complete that provider login before CTM opens.',
        action: 'open-dashboard',
      });
    }

    function showUnpairedIntro(attempted) {
      paint({
        phase: 'unpaired',
        status: 'This ' + device + ' is not paired with this CTM URL.',
        summary: attempted
          ? 'Tap Request Again to show a new approval code in CTM Settings. This page continues automatically after approval.'
          : 'Tap Request Pairing, then approve the matching code in CTM Settings on the coordinator or any hub. This page continues automatically after approval.',
        action: attempted ? 'request-again' : 'request-pairing',
      });
    }

    function onDefinitiveIdentity() {
      if (entryReason === 'ip_locked') { showLocked(); return; }
      const stored = readStoredRequest();
      if (stored) { resumeRequest(stored); return; }
      // ?auto=1 creates at most one request per page: once a create has been attempted, only an
      // explicit tap may send another one.
      if (autoStart && !createAttempted) { requestPairing(); return; }
      showUnpairedIntro(createAttempted);
    }

    // ── one create POST ────────────────────────────────────────────────────────────────────────
    function requestPairing() {
      if (disposed) return;
      const stored = readStoredRequest();
      if (stored) { resumeRequest(stored); return; }
      if (inflight) return;
      cancelTimer();
      // Marked BEFORE the POST: a lost create response can never turn into a repeated automatic
      // create — the retry is the explicit Request Again action only.
      createAttempted = true;
      const gen = generation;
      const token = {};
      inflight = token;
      paint({ phase: 'unpaired', status: 'Creating a pairing request...', summary: '', action: 'none' });
      void (async () => {
        let status = 0;
        let payload = null;
        let failure = null;
        try {
          const res = await fetchImpl(PAIRING_PATH, {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { 'Content-Type': 'application/json', accept: 'application/json' },
            body: REQUEST_BODY,
          });
          status = Number(res && res.status) || 0;
          try { payload = await res.json(); } catch { payload = null; }
          if (!res || !res.ok || !isPlainObject(payload) || payload.ok !== true
            || !isPlainObject(payload.request) || !payload.request.id || !payload.secret) {
            failure = new Error((payload && (payload.message || payload.error)) || 'pairing_request_unconfirmed');
          }
        } catch (err) {
          failure = err;
        }
        if (inflight === token) inflight = null;
        if (stale(gen)) return;
        if (failure) {
          note('pairing-request', { status, code: 'auth_unavailable' });
          // A lost response is NOT proof the Mac never saw the request, so the copy only ever says
          // that the outcome could not be confirmed.
          const reached = status >= 400;
          paint({
            phase: 'unpaired',
            status: reached ? friendlyError(failure) : 'Unable to confirm the pairing request.',
            summary: reached
              ? 'CTM refused the pairing request. Tap Request Again to try once more.'
              : 'This ' + device + ' could not confirm the request reached CTM, so CTM Settings may or may not show a new code. Tap Request Again to send one more — a new approval code may be created.',
            action: 'request-again',
          });
          return;
        }
        note('pairing-request', { status });
        const created = normalizeRequest(payload.request, { secret: payload.secret });
        created.secret = String(payload.secret);
        retryNotBeforeMono = 0;
        pendingRetryAfterMs = 0;
        storeRequest(created);
        resumeRequest(created);
      })();
    }

    // ── one poll at a time ─────────────────────────────────────────────────────────────────────
    function resumeRequest(target) {
      if (disposed) return;
      request = target;
      retryAttempt = 0;
      paint(pendingView(target));
      schedulePoll(target, 0);
    }

    function schedulePoll(target, delayMs, options) {
      const isRetry = !!(options && options.retry);
      if (disposed) return;
      cancelTimer();
      // Hidden or offline: no timer is armed; a wake event resumes the same request.
      if (!isAwake()) return;
      const gen = generation;
      const run = () => { void pollOnce(target, gen); };
      // The server's Retry-After is a floor on the monotonic clock — never truncated by the client
      // budget, so it can never produce an early fetch.
      const wait = Math.max(Number(delayMs) || 0, Math.max(0, retryNotBeforeMono - monotonicNow()));
      if (isRetry) { armRetryTimer(run, wait, () => retryPausedView(target)); return; }
      if (wait > 0) {
        timer = setTimer(() => {
          timer = null;
          if (stale(gen) || !isAwake()) return;
          run();
        }, wait);
        return;
      }
      run();
    }

    async function pollOnce(target, gen) {
      if (stale(gen) || inflight || !isAwake()) return;
      const token = {};
      inflight = token;
      let status = 0;
      let payload = null;
      let failure = false;
      let res = null;
      try {
        res = await fetchImpl(PAIRING_PATH + '/' + encodeURIComponent(target.id) + '/poll', {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ secret: target.secret }),
        });
        status = Number(res && res.status) || 0;
        pendingRetryAfterMs = readRetryAfter(res);
        try { payload = await res.json(); } catch { payload = null; }
        if (!res || !res.ok || !isPlainObject(payload) || payload.ok !== true) failure = true;
      } catch { failure = true; }
      // 404 AND this body code; any other 404 body stays transient.
      const gone = status === 404 && isPlainObject(payload) && payload.error === GONE_ERROR;
      if (inflight === token) inflight = null;
      // A held poll that completes AFTER this phone went hidden/offline arms nothing: the request
      // is retained and a wake event resumes it.
      if (stale(gen)) return;
      // Terminal, and never creates a request (only the Request Again tap does). While
      // hidden/offline it changes nothing; the retained request is re-polled on wake.
      if (gone) { if (isAwake()) { note('pairing-poll', { status }); stopRequest(); paint(goneView(target)); } return; }
      if (failure) { onPollInterrupted(target, status); return; }
      applyPollResult(target, payload, res);
    }

    function applyPollResult(target, payload, res) {
      // Only a response that NAMES this request, comes from this entry's origin and carries a known
      // status may move the lifecycle. A missing request object is transient evidence — never a
      // synthesized id — and always keeps the original request untouched.
      const httpStatus = Number(res && res.status) || 0;
      const provided = isPlainObject(payload.request) ? payload.request : null;
      const providedId = provided && typeof provided.id === 'string' ? provided.id : '';
      const providedOrigin = provided && typeof provided.origin === 'string' ? provided.origin : '';
      const status = String(payload.status || '');
      if (!providedId || providedId !== target.id
        || (providedOrigin && providedOrigin !== (target.origin || origin()))
        || !POLL_STATUSES.has(status)) {
        onPollInterrupted(target, httpStatus);
        return;
      }
      const answer = normalizeRequest(provided, target);
      answer.secret = target.secret;
      if (status === 'approved') {
        const destination = withDesktopReturn(sameOriginUrl(payload.claim && payload.claim.claimUrl), location.search);
        note('pairing-poll', { status: httpStatus });
        stopRequest();
        if (!destination) {
          paint({
            phase: 'denied',
            status: 'This ' + device + ' was approved, but the approval link did not match this CTM URL.',
            summary: 'Nothing was opened. Request pairing again from this ' + device + ' if it is still not paired.',
            action: 'request-again',
          });
          return;
        }
        note('navigate', { status: 0 });
        paint({ phase: 'connected', status: 'Approved. Opening one-time phone pairing...', summary: '', action: 'none' });
        navigate(destination, true);
        return;
      }
      if (status === 'rejected' || status === 'expired') {
        note('pairing-poll', { status: httpStatus });
        stopRequest();
        paint(status === 'rejected'
          ? {
            phase: 'rejected',
            status: 'The pairing request was rejected.',
            summary: 'Nothing was paired. Tap Request Again to show a new code in CTM Settings.',
            action: 'request-again',
          }
          : {
            phase: 'expired',
            status: 'This pairing request expired.',
            summary: 'CTM closed this approval window. Tap Request Again for a new code.',
            action: 'request-again',
          });
        return;
      }
      note('pairing-poll', { status: httpStatus });
      // The approval may legitimately extend its own window, so a validated pending answer refreshes
      // the local expiry and the automatic-retry budget from the server's authoritative values.
      storeRequest(answer);
      applyBudget(res, answer);
      retryAttempt = 0;
      retryNotBeforeMono = 0;
      pendingRetryAfterMs = 0;
      if (!isAwake()) { paint(waitingForPhoneView(answer)); return; }
      paint(pendingView(answer));
      schedulePoll(answer, POLL_INTERVAL_MS);
    }

    // The one automatic-retry budget: remaining server window measured from the response `Date`,
    // then tracked with the injected monotonic clock. No usable Date keeps the budget this
    // controller started with — transport failure can never invent a fresh expiry.
    function applyBudget(res, next) {
      const serverDate = readDateHeader(res);
      const expiresAt = Number(next && next.expires_at) || 0;
      if (!serverDate || !expiresAt) return;
      budgetDeadlineMono = monotonicNow() + Math.max(0, expiresAt - serverDate);
    }

    function onPollInterrupted(target, status) {
      storeRequest(target);
      retryAttempt += 1;
      if (!applyRetryAfterFloor()) { cancelTimer(); paint(retryPausedView(target)); return; }
      if (!isAwake()) {
        cancelTimer();
        paint(waitingForPhoneView(target));
        return;
      }
      note('retry-scheduled', { status });
      paint(interruptedView(target));
      // The armed timer re-checks the budget, so reaching the boundary pauses instead of fetching.
      schedulePoll(target, retryDelay(), { retry: true });
    }

    // ── explicit actions ───────────────────────────────────────────────────────────────────────
    function retry() {
      if (disposed) return;
      if (explicitClaim) { runExplicitClaim(explicitClaim); return; }
      if (inflight) return;
      // An explicit tap is the only thing that restarts the bounded automatic window; the server's
      // own Retry-After floor still holds.
      budgetDeadlineMono = monotonicNow() + DEFAULT_RETRY_BUDGET_MS;
      pendingRetryAfterMs = 0;
      const stored = request || readStoredRequest();
      if (stored) { resumeRequest(stored); return; }
      retryAttempt = 0;
      void verifyIdentity();
    }

    function runExplicitClaim(link) {
      if (disposed || explicitBeginInflight) return;
      explicitBeginInflight = true;
      const gen = generation;
      // The HTML ceremony owns the ready copy; this only clears a stale failure view before a
      // (re)attempt, so a successful retry can never leave the old Retry action behind.
      paint({ phase: 'explicit-claim', status: 'Checking pairing link...', summary: '', action: 'none' });
      void Promise.resolve()
        .then(() => beginExplicitClaim({ claim: link.claim, secret: link.secret }))
        .then(() => { explicitBeginInflight = false; })
        .catch((err) => {
          explicitBeginInflight = false;
          // The failure is never swallowed: the page gets actionable copy and a Retry action, and a
          // late rejection after dispose/replacement renders nothing.
          if (stale(gen)) return;
          paint(explicitClaimFailureView(err, device, link));
        });
    }

    // ── wake events: hidden/offline cancels the timer, a wake is one identity read ──────────────
    function onWakeEvent() {
      if (disposed || explicitClaim) return;
      if (!isAwake()) { cancelTimer(); return; }
      // A paused lifecycle is only resumed by an explicit Retry, and an outstanding server
      // Retry-After floor blocks the automatic identity read too — a visibility/online/pageshow
      // event must not restart the budget or fetch through the floor.
      if (phase === 'retry-paused') return;
      if (monotonicNow() < retryNotBeforeMono) return;
      void wakeVerify();
    }

    function bindWakeEvents() {
      if (listeners.length) return;
      const windowTarget = doc && doc.defaultView ? doc.defaultView : null;
      for (const [target, type] of [[doc, 'visibilitychange'], [windowTarget, 'online'], [windowTarget, 'offline'], [windowTarget, 'pageshow']]) {
        if (!target || typeof target.addEventListener !== 'function') continue;
        target.addEventListener(type, onWakeEvent);
        listeners.push([target, type]);
      }
    }

    function unbindWakeEvents() {
      for (const [target, type] of listeners) {
        try { target.removeEventListener(type, onWakeEvent); } catch { /* expected: already-detached listener */ }
      }
      listeners.length = 0;
    }

    function start(input) {
      const opts = isPlainObject(input) ? input : {};
      if (disposed) return;
      generation += 1;
      inflight = null;
      autoStart = opts.auto === true;
      entryReason = typeof opts.reason === 'string' ? opts.reason : '';
      health = null;
      assetVersion = readAssetVersion();
      // The automatic retry budget starts with the controller, not with the first failure.
      budgetDeadlineMono = monotonicNow() + DEFAULT_RETRY_BUDGET_MS;
      retryAttempt = 0;
      retryNotBeforeMono = 0;
      pendingRetryAfterMs = 0;
      cancelTimer();
      bindWakeEvents();
      // Secondary, display-only information: health never decides a phase or a navigation.
      void loadHealth();
      const claim = typeof opts.claim === 'string' ? opts.claim : '';
      const secret = typeof opts.secret === 'string' ? opts.secret : '';
      if (claim && secret) {
        // A complete claim+secret link is a deliberate passkey ceremony: hand it to the caller's
        // existing ceremony exactly once and never navigate on its behalf.
        explicitClaim = { claim, secret };
        paint({ phase: 'explicit-claim', status: 'Checking pairing link...', summary: '', action: 'none' });
        runExplicitClaim(explicitClaim);
        return;
      }
      explicitClaim = null;
      paint({ phase: 'checking', status: 'Checking pairing link...', summary: '', action: 'none' });
      void verifyIdentity();
    }

    function dispose() {
      if (disposed) return;
      generation += 1;
      disposed = true;
      inflight = null;
      cancelTimer();
      unbindWakeEvents();
      const status = view.status;
      const summary = view.summary;
      paint({ phase: 'disposed', status, summary, action: 'none' });
    }

    return { start, requestPairing, retry, dispose, openPhoneUrl: () => !disposed && explicitClaim?.phoneUrl && navigate(explicitClaim.phoneUrl, false) };
  }

  return { createController, withDesktopReturn, deviceNounFromSearch };
});
