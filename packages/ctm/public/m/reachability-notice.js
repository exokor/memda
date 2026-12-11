// The relay edge refuses an offline tenant with a TCP close and no HTTP response
// (ctm-relay/lib/edge.js), so fetch('/api/auth/me') rejects with a TypeError and no `.status`.
// auth-recovery-policy.js reads that as `status 0` -> retry, and the phone rendered it with the
// AUTH-recovery copy ("CTM is reconnecting this phone...") above a "Retry identity check" button
// whose handler never called render() -- an auth claim about a network fact, over a button that
// visibly did nothing (a retry must settle into a readable state, never an endless loader).
//
// This module owns the honest copy for that state and the ONE retry sequence that always repaints.
// It is a classic script (public/m/index.html loads it before /m/app.js, public/m/sw.js precaches
// it) exposing window.CTMReachabilityNotice. Its functions are pure or dependency-injected: the
// caller passes `esc`, `state`, `render` and the two calls to make, so app.js keeps its size freeze
// (app.js has 0 lines of headroom) and gains no second renderer, no second classifier and no
// second retry loop.
(function(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMReachabilityNotice = api;
})(typeof window !== 'undefined' ? window : globalThis, function createReachabilityNoticeModule() {
  'use strict';

  // The one sentence the unreachable state may say about what did NOT happen. It is a literal, never
  // an interpolation, so no caller value can ever reach it.
  const UNREACHABLE_DETAIL = 'This computer or its relay connection is offline. Saved sessions and queued actions were not opened or sent.';

  // A probe of the relay's APEX (the parent domain of the phone's own origin) tells a
  // relay EDGE refusal apart from a computer that is simply offline. The relay answers its apex
  // (`GET /` on the parent domain) even while it resets every subdomain connection it is refusing.
  const EDGE_CHECK_TTL_MS = 30_000;
  const EDGE_CHECK_TIMEOUT_MS = 4_000;

  // The probe is per-origin: one in-flight promise is shared and its verdict is served from here for
  // EDGE_CHECK_TTL_MS. Module-scoped so every caller (the page's one transport hold) reuses it.
  const edgeCheckCache = new Map();
  let edgeCheckInFlight = null;

  /**
   * The relay apex to probe for this page, or null when this page is not behind a relay we may
   * probe. Eligible only for an https page whose hostname has at least three DNS labels and is not an
   * IP literal, `localhost`, an mDNS `.local` name or a Tailscale `.ts.net` name; the port is dropped
   * and the first label (the machine's own subdomain) is removed.
   * @param {{ protocol?: string, hostname?: string } | null | undefined} locationLike
   * @returns {string|null}
   */
  function edgeCheckOrigin(locationLike) {
    if (!locationLike || typeof locationLike !== 'object') return null;
    if (String(locationLike.protocol || '') !== 'https:') return null;
    const hostname = String(locationLike.hostname || '').trim();
    if (!hostname) return null;
    if (hostname === 'localhost' || hostname.endsWith('.local') || hostname.endsWith('.ts.net')) return null;
    // An IPv6 literal arrives bracketed from location.hostname and bare from a caller; either way it
    // carries a colon. An IPv4 literal is four dotted numeric labels.
    if (hostname.includes(':')) return null;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname)) return null;
    const labels = hostname.split('.');
    if (labels.length < 3 || labels.some((label) => label === '')) return null;
    return `https://${labels.slice(1).join('.')}`;
  }

  /**
   * Probe the relay apex once. Resolves `'edge_answers'` (the fetch settled — any response, an
   * opaque one included) or `'edge_silent'` (it rejected or the timeout aborted it); `'skipped'` when
   * there is no origin to probe. The verdict is cached for EDGE_CHECK_TTL_MS and concurrent callers
   * share one in-flight fetch, so a page with several blocked-surface renders probes at most once.
   * @param {{ fetchImpl?: Function, origin?: string|null, timeoutMs?: number, now?: () => number }} options
   * @returns {Promise<'edge_answers'|'edge_silent'|'skipped'>}
   */
  async function runEdgeCheck(options = {}) {
    const origin = options.origin ? String(options.origin) : '';
    if (!origin) return 'skipped';
    const now = typeof options.now === 'function' ? options.now : Date.now;
    const fresh = edgeCheckCache.get(origin);
    if (fresh && (now() - fresh.at) < EDGE_CHECK_TTL_MS) return fresh.result;
    if (edgeCheckInFlight && edgeCheckInFlight.origin === origin) return edgeCheckInFlight.promise;
    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Math.max(0, Number(options.timeoutMs)) : EDGE_CHECK_TIMEOUT_MS;
    const promise = (async () => {
      const result = await probeEdgeOrigin(options.fetchImpl, origin, timeoutMs);
      edgeCheckCache.set(origin, { at: now(), result });
      return result;
    })();
    edgeCheckInFlight = { origin, promise };
    try {
      return await promise;
    } finally {
      if (edgeCheckInFlight && edgeCheckInFlight.promise === promise) edgeCheckInFlight = null;
    }
  }

  /** One probe: a no-cors, cache-less, credential-less GET of the apex, aborted after timeoutMs. */
  async function probeEdgeOrigin(fetchImpl, origin, timeoutMs) {
    const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : (typeof fetch === 'function' ? fetch : null);
    if (typeof fetchFn !== 'function') return 'edge_silent';
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => { try { controller.abort(); } catch { /* expected: an already-settled probe need not abort */ } }, timeoutMs) : null;
    try {
      await fetchFn(`${origin}/`, Object.assign({ mode: 'no-cors', cache: 'no-store', credentials: 'omit' }, controller ? { signal: controller.signal } : {}));
      return 'edge_answers';
    } catch {
      // expected: a refused/reset edge connection and the timeout abort are the same fact — the relay is silent
      return 'edge_silent';
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * The page arms this on a held TRANSPORT failure — the phone cannot tell a relay
   * EDGE refusal apart from a computer that is down. It probes the relay apex ONCE per episode
   * (`state.edgeCheck` is the guard; runEdgeCheck caches the fetch for 30 s) and, when it settles,
   * re-runs the caller's ONE classify/render path so the blocked card updates. `edge_answers` also
   * swaps the header pill to "Relay refused". The caller owns state/render/pill/fetch, so app.js
   * (line-frozen) holds no probe logic of its own. Never rejects.
   * @param {{ state?: object, locationLike?: object, render?: () => void, setConnection?: (kind: string, text: string) => void,
   *           reportError?: (err: unknown) => void, fetchImpl?: Function }} options
   * @returns {Promise<'edge_answers'|'edge_silent'|'skipped'>}
   */
  async function armEdgeCheckOnTransportFailure(options = {}) {
    const state = options.state || {};
    if (state.edgeCheck) return state.edgeCheck; // once per episode (cleared with the transient auth)
    const origin = edgeCheckOrigin(options.locationLike);
    state.edgeCheck = origin ? 'pending' : 'skipped';
    if (!origin) return 'skipped';
    let result = 'edge_silent';
    try {
      result = await runEdgeCheck({ origin, fetchImpl: options.fetchImpl, now: options.now });
    } catch (err) {
      // expected: runEdgeCheck resolves; a fetchImpl that throws synchronously only means "silent"
      if (typeof options.reportError === 'function') options.reportError(err);
    }
    state.edgeCheck = result || 'skipped';
    if (state.transientAuth?.transport) {
      if (result === 'edge_answers' && typeof options.setConnection === 'function') options.setConnection('stale', 'Relay refused');
      if (typeof options.render === 'function') options.render();
    }
    return state.edgeCheck;
  }

  /** The notice markup: the caller's `esc` guards the title; the detail is a module literal. */
  function renderBlockedNotice({ title, detail, checking, lastCheckAt, esc }) {
    const lastCheckAtText = formatCheckTime(lastCheckAt);
    const lastCheck = lastCheckAtText ? `<p class="dim" aria-live="polite">Last check ${esc(lastCheckAtText)} — no answer</p>` : '';
    return `<div class="empty-state"><strong>${esc(title)}</strong>`
      + `<p>${detail}</p>`
      + `<button class="secondary-btn compact" type="button" data-private-scope-retry ${checking ? 'disabled aria-busy="true"' : ''}>${checking ? 'Checking…' : 'Try again'}</button>`
      + lastCheck
      + '</div>';
  }

  // Was the held transient-auth failure a TRANSPORT failure -- i.e. no HTTP status at all? The
  // boolean is recorded by holdTransientMobileAuth from the error itself
  // (`!(Number(err?.status) > 0)`), so nothing here has to guess at a code's spelling
  // ('Failed_to_fetch' / 'Load_failed' / 'NetworkError...' all differ per engine and per fetch path).
  // A held failure of any other shape, or no held failure at all, is NOT this state.
  function isTransportFailure(transientAuth) {
    return transientAuth?.transport === true;
  }

  // HH:MM:SS in the phone's own timezone; '' when nothing has been checked yet. Kept total (never
  // throws) so a bad caller value can only ever omit the line, never break the whole notice.
  function formatCheckTime(value) {
    const at = Number(value);
    if (!Number.isFinite(at) || at <= 0) return '';
    const date = new Date(at);
    const pad = (part) => String(part).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  /**
   * The unreachable state's HTML. Every interpolated value goes through the caller's `esc`
   * (app.js's own escaper), and the button keeps the existing `data-private-scope-retry` hook so
   * the phone's delegated click handler is the only retry entry point. `options.detail`, when the
   * classifier names a different reach fact (an edge probe that found the relay silent), replaces the
   * default sentence; an absent detail keeps today's copy byte-for-byte.
   * @param {{ host?: string, detail?: string, lastCheckAt?: number|null, checking?: boolean, esc?: (value: unknown) => string }} options
   * @returns {string}
   */
  function renderUnreachable(options = {}) {
    const esc = typeof options.esc === 'function' ? options.esc : (value) => String(value == null ? '' : value);
    return renderBlockedNotice({
      title: `Can't reach ${options.host || ''}`,
      detail: options.detail || UNREACHABLE_DETAIL,
      checking: options.checking === true,
      lastCheckAt: options.lastCheckAt,
      esc,
    });
  }

  /**
   * The phone's ONE explicit re-check, driven by the caller's own state/renderer so this
   * module holds no DOM and no app state. The checking state is painted FIRST and the outcome is
   * painted from `finally`, so every exit -- success, failure and a synchronous throw -- settles the
   * button. The caller's health re-check rides along, but it needs a ready
   * private lease and therefore never decides this verdict; the identity retry does.
   *
   * The returned promise rejects if `retry` does; the caller owns that tail (app.js reports it
   * through its existing ClientErrors sink).
   * @param {{ state?: object, render?: () => void, retry?: () => Promise<unknown>|unknown, refresh?: () => unknown }} options
   * @returns {Promise<boolean>} true when the retry reported that the phone is private-ready again
   */
  async function runReachabilityRetry(options = {}) {
    const state = options.state || {};
    if (state.reachChecking === true) return false;
    const render = typeof options.render === 'function' ? options.render : () => {};
    const retry = typeof options.retry === 'function' ? options.retry : () => Promise.resolve(false);
    const refresh = typeof options.refresh === 'function' ? options.refresh : () => null;
    const now = typeof options.now === 'function' ? options.now : Date.now;
    state.reachChecking = true;
    render();
    try {
      // The identity retry settles FIRST, and the health re-check then rides along on whatever
      // lease the retry left behind. These two calls are one owner action, not two reads: the retry's
      // own re-preparation already forces the health read (a lease change jumps the TTL, app.js
      // refreshPhoneHealth), so the caller's `refresh` forces nothing extra when the lease moved —
      // while a retry that does NOT re-prepare still gets its forced read (the caller decides, from the
      // lease it captured, which case it is). The old order fired the forced read against the lease the
      // retry was about to retire, so that read was discarded and the tap cost two reads.
      // The inner `finally` keeps the ride-along unconditional: a rejected retry still re-checks
      // health (and still propagates — the caller owns that tail).
      let ready = false;
      try { ready = (await retry()) === true; } finally { refresh(); }
      return ready;
    } finally {
      state.reachChecking = false;
      state.reachCheckAt = now();
      render();
    }
  }

  // The codes that mean "the
  // LINK was down — the hub could not be reached or timed out", read straight off
  // public/m/phone-blocked-state.js's classifier so the auto path and the card agree: its transport
  // branches are `offline` (its line 94), the held-transport / `status === 0` branch (its lines
  // 104-116) and the 5xx branch (its lines 131-143), plus the scope codes app.js writes when the
  // scope read never reached this origin — its own default `private_scope_unavailable` (app.js:406)
  // and the 503 `private_scope_auth_unavailable` (a >= 500 the classifier itself calls `unreachable`).
  // A code OUTSIDE this set is an access refusal or an identity change, never a reach fact.
  const LINK_BACK_CODES = new Set([
    'private_scope_unavailable', 'private_scope_auth_unavailable', 'unreachable', 'offline', 'machine_restarting',
  ]);

  // The refusals a returned link must NEVER auto-re-run: phone-blocked-state.js's MISSING_AUTH_CODES
  // (its line 25), TERMINAL_AUTH_CODES + the `device_token_*` family (its lines 29-32, 55-57),
  // IDENTITY_CHANGED_CODES (its line 35) and its `ip_locked` rule (its line 146). A link coming back
  // proves nothing about a revoked device, a 401/403 class refusal or a moved instance.
  const AUTH_REFUSAL_CODES = new Set([
    'unauthorized', 'missing_token', 'missing-token', 'auth_required',
    'token_revoked', 'token_expired', 'invalid_token', 'signed_out',
    'device_revoked', 'device_expired', 'iphone_revoked',
    'instance_changed', 'identity_mismatch', 'ip_locked',
  ]);

  /** Codes arrive dashed or underscored depending on the producer; one spelling for every comparison. */
  function normalizeCode(value) {
    return String(value == null ? '' : value).trim().replace(/-/g, '_');
  }

  /** True only for a pause whose recorded evidence is a reach fact, never an access refusal. */
  function isLinkBackPause(state) {
    if (!LINK_BACK_CODES.has(normalizeCode(state.privateScopeError))) return false;
    const reason = normalizeCode(state.authActionReason);
    return !AUTH_REFUSAL_CODES.has(reason) && !reason.startsWith('device_token_');
  }

  /**
   * The phone re-runs its own identity check when its WebSocket opens again after a
   * TRANSPORT pause, with no tap. It runs the SAME single sequence the button runs
   * (runReachabilityRetry), so the Checking… paint, the health ride-along, the always-repaint rule
   * and the once-in-flight guard are shared, never re-invented here.
   *
   * It fires at most ONCE per paused episode: `state.reachAutoRetryFor` records the scope code it
   * already re-ran for, so a second `open`, or a retry that settled with the pause still recorded,
   * does nothing — while a later episode (the error was cleared and then set again) may try once
   * more. An access refusal (AUTH_REFUSAL_CODES) is never auto-retried; only the owner's tap is.
   * @param {{ state?: object, render?: () => void, retry?: () => Promise<unknown>|unknown, refresh?: () => unknown, now?: () => number }} options
   * @returns {Promise<boolean>} true when the auto retry reported the phone private-ready again
   */
  async function autoRetryOnLinkBack(options = {}) {
    const state = options.state || {};
    const code = normalizeCode(state.privateScopeError);
    // No pause recorded: the episode is over, so release the once-guard for the next one.
    if (!code) { state.reachAutoRetryFor = ''; return false; }
    // A retry is already running (the button painted Checking…) — never a second one.
    if (state.reachChecking === true) return false;
    // Already re-ran for this exact episode, or this is not a reach fact at all.
    if (code === state.reachAutoRetryFor) return false;
    if (!isLinkBackPause(state)) return false;
    state.reachAutoRetryFor = code;
    const ready = await runReachabilityRetry(options);
    // A retry that cleared the pause ends the episode: release the guard now, so the NEXT outage with
    // the same code (no clean `open` in between) still gets its one automatic retry.
    if (!normalizeCode(state.privateScopeError)) state.reachAutoRetryFor = '';
    return ready;
  }

  return {
    UNREACHABLE_DETAIL, EDGE_CHECK_TTL_MS, EDGE_CHECK_TIMEOUT_MS,
    isTransportFailure, formatCheckTime, renderUnreachable, renderBlockedNotice,
    edgeCheckOrigin, runEdgeCheck, armEdgeCheckOnTransportFailure, runReachabilityRetry, autoRetryOnLinkBack,
  };
});
