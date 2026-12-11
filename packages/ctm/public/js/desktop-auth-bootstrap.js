(function attachDesktopOwnerAccess(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && root.document) root.DesktopOwnerAccess = api.createDesktopOwnerAccess({ window: root });
})(typeof window !== 'undefined' ? window : globalThis, function createDesktopOwnerAccessModule() {
  'use strict';

  const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
  const OWNER_SOURCE = 'microsoft-owner-session';
  const DEVICE_SOURCE = 'device-token';
  const ACTIVITY_INTERVAL_MS = 60_000;
  const MAX_DISPLAY_LABEL = 120;
  // Every identity read gets a deadline that CANCELS the request. The reads this module makes
  // (owner/status, me, owner/session) gate the whole page boot -- root-private-state-runtime.js's
  // prepareForDesktopAccess awaits desktopAccess.prepareDesktopAccess() before it calls connect() -- so
  // a request the server accepts but never answers parks the boot with NO socket at all, and the page
  // never recovers (measured: wsReadyState null, bootReady false, page.waitForFunction times out).
  // private-state-scope.js has had this deadline for its own identity read since it was written
  // (PRIVATE_SCOPE_READ_TIMEOUT_MS = 10000); this module was the outlier it did not cover. Same value,
  // same rule: an aborted read rejects, and prepareDesktopAccess' existing catch falls through to the
  // /api/auth/me identity read (and then to legacy/device access) instead of hanging forever.
  const BOOT_READ_TIMEOUT_MS = 10_000;

  // The one place the deadline is applied. Module scope on purpose: createDesktopOwnerAccess is under
  // the file-size lint's per-function ratchet, so the boot read's deadline must not grow its body.
  // No AbortSignal.timeout in this runtime: send no signal rather than throw (private-state-scope.js'
  // rule). A caller that already governs its own cancellation keeps it.
  function bootReadInit(init, deps, win) {
    if (init && init.signal) return init;
    const api = (deps && deps.AbortSignal) || (win && win.AbortSignal)
      || (typeof AbortSignal !== 'undefined' ? AbortSignal : null);
    if (!api || typeof api.timeout !== 'function') return init;
    return { ...init, signal: api.timeout(BOOT_READ_TIMEOUT_MS) };
  }

  function safeReturnPath(value) {
    return value === '/setup.html' ? '/setup.html' : '/';
  }

  function safeCode(value) {
    const code = String(value || '');
    return /^[a-z0-9_]{1,64}$/u.test(code) ? code : '';
  }

  function boundedIdentifier(value) {
    const id = String(value || '');
    return /^[A-Za-z0-9_-]{1,128}$/u.test(id) ? id : '';
  }

  // The ONE shared code vocabulary, from the browser global the pages load first else
  // from the module beside this file. A hard dependency: with no policy nothing is guessed.
  function resolveAuthRecoveryPolicy() {
    const globalPolicy = typeof globalThis !== 'undefined' ? globalThis.CTMAuthRecoveryPolicy : null;
    if (globalPolicy && typeof globalPolicy.classifyIdentityResponse === 'function'
      && typeof globalPolicy.classifyAuthSignal === 'function') return globalPolicy;
    if (typeof module === 'object' && module && module.exports) {
      try {
        const required = require('./auth-recovery-policy');
        return required && typeof required.classifyIdentityResponse === 'function' ? required : null;
      } catch { return null; }
    }
    return null;
  }

  const AUTH_RECOVERY_POLICY = resolveAuthRecoveryPolicy();

  function ownerLoginMessage(code) {
    const messages = {
      owner_not_configured: 'Microsoft owner sign-in is not configured on this CTM host yet.',
      owner_login_cancelled: 'Sign-in was cancelled. You can try again when ready.',
      owner_auth_cancelled: 'Sign-in was cancelled. You can try again when ready.',
      owner_wrong_account: 'This Microsoft account is not bound as the CTM owner.',
      owner_auth_wrong_account: 'This Microsoft account is not bound as the CTM owner.',
      owner_session_expired: 'Your CTM owner session expired. Sign in again to continue.',
      owner_denied: 'This Microsoft account is not authorized for this CTM host.',
      owner_unavailable: 'Owner sign-in is temporarily unavailable. Try again shortly.',
      owner_auth_unavailable: 'Owner sign-in is temporarily unavailable. Try again shortly.',
      signed_out: 'You signed out of CTM.',
    };
    return messages[safeCode(code)] || 'Sign in with the Microsoft account bound to this CTM host.';
  }

  function makeHttpError(status, code) {
    const error = new Error('Owner access request failed');
    error.status = Number(status) || 0;
    error.code = safeCode(code);
    return error;
  }

  async function responsePayload(response) {
    if (!response || typeof response.json !== 'function') return null;
    try { return await response.json(); }
    catch { /* expected: empty 204 or non-JSON body has no payload; HTTP status remains authoritative. */ return null; }
  }

  function createDesktopOwnerAccess(initialDeps = {}) {
    let deps = {};
    let win = null;
    let location = null;
    let originalFetch = null;
    let wrappedFetch = null;
    let boundWindowFetchSource = null;
    let boundWindowFetchOwner = null;
    let boundWindowFetch = null;
    let legacyToken = '';
    let mode = 'legacy';
    let csrfToken = '';
    let ownerSessionId = '';
    let displayLabel = '';
    let deviceTerminalNotified = false;
    let ticketProtocols = null;
    let preparing = null;
    let accessEpoch = 0;
    let configured = false;
    let activityTimer = null;
    let lastActivitySentAt = 0;
    let terminalNotified = false;
    let ownerMutationBlocked = false;
    let activityHandler = null;
    let activityContext = null;
    let ownerSetupLoading = null;
    let ownerSetupCandidates = [];
    let ownerSetupGeneration = null;
    let ownerSetupStatus = null;
    // The identity generation moves only when a NEWER identity is adopted (or retired).
    let identityGeneration = 0;
    let pendingIdentityVerification = null;
    let pendingIdentityFence = {};
    const appliedVerifications = new WeakSet();
    // The loopback AUTO-CLAIM.
    // `claimAttempted` is the page-load latch — at most ONE automatic claim attempt until one SUCCEEDS
    // (a real credential then exists, so a later refusal of a rotated/expired row may claim again);
    // `claimInFlight` de-dupes concurrent claims into the one POST. The raw credential never reaches JS:
    // the server sets the HttpOnly cookie and the body carries only `{ok, claimed, reason}`.
    let claimAttempted = false;
    let claimInFlight = null;

    function staleAccessError() {
      const error = new Error('owner_access_stale');
      error.code = 'owner_access_stale';
      return error;
    }

    function isCurrentEpoch(epoch) { return epoch === accessEpoch; }

    function captureAccessContext() {
      return Object.freeze({
        epoch: accessEpoch,
        mode,
        ownerSessionId,
        csrfToken,
        legacyToken,
        originalFetch,
      });
    }

    function captureRequestContext() {
      const context = captureAccessContext();
      return Object.freeze({
        isCurrent: () => isCurrentAccessContext(context),
        prepareRequest: (input, init) => prepareRequest(input, init, context),
        handleAuthFailure: error => handleAuthFailure(error, context),
      });
    }

    function isCurrentAccessContext(context) {
      return Boolean(context
        && context.epoch === accessEpoch
        && context.mode === mode
        && context.ownerSessionId === ownerSessionId
        && context.csrfToken === csrfToken
        && context.legacyToken === legacyToken
        && context.originalFetch === originalFetch);
    }

    // ONE fresh RAW identity read (no cache, no wrapped fetch), single-flight, fenced by
    // the epoch AND identity generation captured when it started.
    function verifyIdentity() {
      if (pendingIdentityVerification
        && pendingIdentityFence.epoch === accessEpoch
        && pendingIdentityFence.generation === identityGeneration) return pendingIdentityVerification;
      const fence = { epoch: accessEpoch, generation: identityGeneration };
      const fetcher = originalFetch;
      const read = (async () => {
        let status = 0;
        let payload = null;
        try {
          const response = await fetcher('/api/auth/me', {
            method: 'GET', credentials: 'same-origin', cache: 'no-store',
            headers: { Accept: 'application/json' },
          });
          status = Number(response && response.status) || 0;
          payload = await responsePayload(response);
        } catch { status = 0; payload = null; }
        const verdict = AUTH_RECOVERY_POLICY
          ? AUTH_RECOVERY_POLICY.classifyIdentityResponse({ status, payload })
          : { kind: 'retry', code: 'auth_policy_unavailable' };
        return {
          stale: !isCurrentFence(fence), epoch: fence.epoch, generation: fence.generation,
          status, payload, auth: (payload && payload.auth) || null, verdict,
        };
      })();
      const tracked = read.then((result) => {
        if (pendingIdentityVerification === tracked) { pendingIdentityVerification = null; pendingIdentityFence = {}; }
        return result;
      });
      pendingIdentityVerification = tracked;
      pendingIdentityFence = fence;
      // A rejection must not stay cached: the next failure has to be able to read again.
      tracked.catch(() => { if (pendingIdentityVerification === tracked) { pendingIdentityVerification = null; pendingIdentityFence = {}; } });
      return tracked;
    }

    function isCurrentFence(fence) {
      return !!fence && fence.epoch === accessEpoch && fence.generation === identityGeneration;
    }

    // The read above is PURE — it classifies and returns, and never notifies, latches or
    // navigates. Application lives here, once per RESULT object, so every caller of one failure may
    // attach it without the verdict (and its callbacks) firing twice.
    function applyVerificationResult(result) {
      if (!result || result.stale || !isCurrentFence(result)) return;
      if (appliedVerifications.has(result)) return;
      appliedVerifications.add(result);
      applyVerificationVerdict(result);
    }

    // (capture only — no desktop render surface is in scope): the same bounded trace and
    // sessionStorage key the phone writes. Best-effort, and it never invents an instance id: the WS
    // hello is not observed here, so `lastKnownInstanceId` stays unset (null).
    let desktopAuthTrace = null;
    function recordDesktopAuthEvent(event, fields = {}) {
      try {
        if (!desktopAuthTrace) {
          const api = win && win.CTMAuthRecoveryTrace;
          if (!api || typeof api.createRecoveryTrace !== 'function') return;
          let storage = null;
          try { storage = (win && win.sessionStorage) || null; } catch { storage = null; }
          desktopAuthTrace = api.createRecoveryTrace({ storage });
        }
        desktopAuthTrace.record({ event, phase: 'dashboard', ...fields });
      } catch { /* expected: the recovery trace is a best-effort local diagnostic, so its own failure may never change auth behaviour */ }
    }

    // Availability, never identity: a FIXED code through the existing retry hook. No raw error, no
    // token and no terminal verdict — so a verification that throws stays bounded and retryable.
    function reportVerificationFailure(code) {
      const fallback = mode === 'device' ? 'device_auth_unavailable' : 'owner_auth_unavailable';
      const callback = mode === 'device' ? deps.onDeviceRetryableFailure : deps.onRetryableFailure;
      if (typeof callback === 'function') callback({ code: safeCode(code) || fallback });
    }

    // The verdict re-checks its fence HERE, so a read from an older epoch/generation cannot
    // notify, latch or navigate even if it resolves while a newer prepare is pending.
    function applyVerificationVerdict(result) {
      if (!result || result.stale || !isCurrentFence(result)) return;
      const kind = result.verdict && result.verdict.kind || 'retry';
      const code = safeCode(result.verdict && result.verdict.code);
      recordDesktopAuthEvent('identity', {
        status: Number(result.status) || 0,
        code,
        authenticated: kind === 'authenticated',
        source: result.auth && result.auth.source ? result.auth.source : '',
      });
      if (kind === 'authenticated') return;
      if (kind === 'denied') {
        // Egress a local 403 that a proxy or an invalid browser Origin explains carries
        // the server's own one-line `message`. Show it through the existing owner-setup status writer
        // (never a new DOM surface). An unhinted denial is unchanged — a silent return, as before.
        const verdict = result.verdict || {};
        if (typeof verdict.hint === 'string' && verdict.hint
          && typeof verdict.message === 'string' && verdict.message) {
          setOwnerSetupStatus(verdict.message, 'Local access only');
        }
        return;
      }
      if (kind === 'retry') {
        reportVerificationFailure(code);
        return;
      }
      ownerMutationBlocked = true;
      ticketProtocols = null;
      if (mode === 'device') {
        if (deviceTerminalNotified) return;
        deviceTerminalNotified = true;
        if (typeof deps.onDeviceAuthRequired === 'function') deps.onDeviceAuthRequired({ code: code || 'device_auth_expired' });
        return;
      }
      if (terminalNotified) return;
      terminalNotified = true;
      if (typeof deps.onAuthRequired === 'function') deps.onAuthRequired({ code: code || 'owner_session_expired' });
    }

    function configure(nextDeps = {}) {
      const previousWindow = win;
      const previousLocation = location;
      const previousFetch = originalFetch;
      const previousLegacyToken = legacyToken;
      const merged = { ...deps, ...nextDeps };
      const nextWindow = merged.window || win || (typeof window !== 'undefined' ? window : globalThis);
      const nextLocation = merged.location || (nextWindow && nextWindow.location)
        || { origin: 'http://localhost', protocol: 'http:', host: 'localhost' };
      const nextLegacyToken = String(merged.legacyToken || '');
      let nextFetch = typeof merged.fetch === 'function' ? merged.fetch : null;
      if (!nextFetch && nextWindow === previousWindow && wrappedFetch && nextWindow?.fetch === wrappedFetch) {
        nextFetch = previousFetch;
      }
      if (!nextFetch && nextWindow && typeof nextWindow.fetch === 'function') {
        if (nextWindow === boundWindowFetchOwner && nextWindow.fetch === boundWindowFetchSource && boundWindowFetch) {
          nextFetch = boundWindowFetch;
        } else {
          boundWindowFetchOwner = nextWindow;
          boundWindowFetchSource = nextWindow.fetch;
          boundWindowFetch = nextWindow.fetch.bind(nextWindow);
          nextFetch = boundWindowFetch;
        }
      }
      if (!nextFetch) nextFetch = globalThis.fetch;
      const contextChanged = configured && (previousWindow !== nextWindow
        || previousLocation !== nextLocation || previousFetch !== nextFetch
        || previousLegacyToken !== nextLegacyToken);
      if (contextChanged) {
        accessEpoch += 1;
        identityGeneration += 1;
        preparing = null;
        stopActivityTracking();
        if (previousWindow !== nextWindow && wrappedFetch && previousWindow?.fetch === wrappedFetch) {
          previousWindow.fetch = previousFetch;
          wrappedFetch = null;
        }
      }
      deps = merged;
      win = nextWindow;
      location = nextLocation;
      legacyToken = nextLegacyToken;
      originalFetch = nextFetch;
      if (!originalFetch) throw new Error('Desktop owner access requires fetch');
      configured = true;
      if (contextChanged && mode === 'owner') {
        installFetchWrapper();
        startActivityTracking(captureAccessContext());
      }
      return access;
    }

    function resolveUrl(input) {
      const raw = input && typeof input === 'object' && 'url' in input ? input.url : input;
      try { return new URL(String(raw || ''), location.origin); } catch { return null; }
    }

    function shouldHandleOwnerApi(input, context = captureAccessContext()) {
      if (context.mode !== 'owner' && context.mode !== 'device') return false;
      if (context.mode === 'owner' && !context.csrfToken) return false;
      const url = resolveUrl(input);
      return !!url && url.origin === location.origin && url.pathname.startsWith('/api/');
    }

    function shouldAddCsrf(input, init, context = captureAccessContext()) {
      if (context.mode !== 'owner' || !shouldHandleOwnerApi(input, context)) return false;
      const requestMethod = input && typeof input === 'object' && input.method;
      const method = String((init && init.method) || requestMethod || 'GET').toUpperCase();
      return !SAFE_METHODS.has(method);
    }

    function deviceMutationBlockedError() {
      return makeHttpError(403, 'device_auth_required');
    }

    function stripCapturedLegacyQueryToken(input, context = captureAccessContext()) {
      const url = resolveUrl(input);
      if (!url || url.origin !== location.origin || !url.pathname.startsWith('/api/')) return input;
      const tokens = url.searchParams.getAll('token');
      if (tokens.length !== 1 || tokens[0] !== context.legacyToken) return input;
      url.searchParams.delete('token');
      const RequestCtor = (win && win.Request) || globalThis.Request;
      if (RequestCtor && input instanceof RequestCtor) return new RequestCtor(url.href, input);
      if (input instanceof URL) return url;
      return url.href;
    }

    function prepareRequest(input, init, context = captureAccessContext()) {
      if (!isCurrentAccessContext(context)) throw staleAccessError();
      if (!shouldHandleOwnerApi(input, context)) return { input, init, ownerHandled: false };
      if (ownerMutationBlocked && !SAFE_METHODS.has(requestMethod(input, init))) {
        throw context.mode === 'device' ? deviceMutationBlockedError() : makeHttpError(403, 'owner_session_required');
      }
      const HeadersCtor = (win && win.Headers) || globalThis.Headers;
      const RequestCtor = (win && win.Request) || globalThis.Request;
      const inheritedHeaders = RequestCtor && input instanceof RequestCtor ? input.headers : undefined;
      const headers = new HeadersCtor(inheritedHeaders || undefined);
      new HeadersCtor(init && init.headers || undefined).forEach((value, name) => headers.set(name, value));
      if (context.legacyToken && headers.get('authorization') === `Bearer ${context.legacyToken}`) headers.delete('authorization');
      if (shouldAddCsrf(input, init, context)) headers.set('X-CTM-CSRF', context.csrfToken);
      let fetchInput;
      fetchInput = stripCapturedLegacyQueryToken(input, context);
      return { input: fetchInput, init: { ...(init || {}), headers }, ownerHandled: true };
    }

    function requestMethod(input, init) {
      const requestMethod = input && typeof input === 'object' && input.method;
      return String((init && init.method) || requestMethod || 'GET').toUpperCase();
    }

    function fetchWithOwnerCsrf(input, init, context = captureAccessContext(), fetcher = context.originalFetch, handleAuth = true) {
      let prepared;
      try { prepared = prepareRequest(input, init, context); }
      catch (error) { return Promise.reject(error); }
      if (!isCurrentAccessContext(context)) return Promise.reject(staleAccessError());
      const ownerHandled = prepared.ownerHandled;
      let pending;
      try { pending = fetcher(prepared.input, prepared.init); }
      catch (error) { pending = Promise.reject(error); }
      if (!ownerHandled || !handleAuth) {
        // Legacy (loopback) requests are left byte-identical EXCEPT the ONE refusal that
        // means "this browser holds no desktop credential" — the kernel proof can mint one, so claim once
        // and retry THIS request once. A caller that opted out (`handleAuth === false`) is untouched.
        if (handleAuth && context.mode === 'legacy') return claimOnOwnerRefusal(pending, prepared, context, fetcher);
        return pending;
      }
      return Promise.resolve(pending).then(async (response) => {
        if (isCurrentAccessContext(context) && response && (response.status === 401 || response.status === 403)) {
          await handleResponseAuthFailure(response, context);
        }
        return response;
      }, (error) => {
        if (isCurrentAccessContext(context)) {
          const hasInitSignal = prepared.init && Object.prototype.hasOwnProperty.call(prepared.init, 'signal');
          const RequestCtor = (win && win.Request) || globalThis.Request;
          const requestSignal = hasInitSignal ? prepared.init.signal
            : RequestCtor && input instanceof RequestCtor ? input.signal : null;
          const callerCanceled = requestSignal?.aborted === true && error?.name === 'AbortError';
          if (!callerCanceled) handleAuthFailure(error, context);
        }
        throw error;
      });
    }

    // POST the loopback auto-claim ONCE and resolve the claim body. Single-flight and
    // never throws: a refused or failed claim resolves `{ok:false, claimed:false, reason}`. Exposed so
    // UI sites can drive the claim themselves; the automatic path uses claimLocalBrowserOnce below.
    function claimLocalBrowser() {
      if (claimInFlight) return claimInFlight;
      const fetcher = originalFetch;
      claimInFlight = (async () => {
        let response;
        try {
          response = await fetcher('/api/auth/desktop-browser/claim', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' }, body: '{}',
          });
        } catch (error) {
          return { ok: false, status: 0, claimed: false, reason: 'claim_request_failed' };
        }
        const payload = await responsePayload(response);
        const status = Number(response && response.status) || 0;
        const claimed = !!(payload && payload.claimed === true);
        return {
          ok: status >= 200 && status < 300,
          status,
          claimed,
          reason: safeCode(payload && payload.reason) || (claimed ? '' : 'local_browser_unproven'),
        };
      })();
      claimInFlight.then(() => { claimInFlight = null; }, () => { claimInFlight = null; });
      return claimInFlight;
    }

    // The AUTOMATIC path's one-per-page-load latch. A SUCCESS re-arms it (the browser now holds a real
    // credential); a refusal leaves it latched, so a refused proof is never retried in a loop.
    async function claimLocalBrowserOnce() {
      if (claimAttempted) return { ok: false, claimed: false, reason: 'claim_already_attempted' };
      claimAttempted = true;
      const claim = await claimLocalBrowser();
      if (claim && claim.claimed === true) claimAttempted = false;
      return claim;
    }

    // A legacy (loopback) request was refused for want of a desktop credential. Claim ONCE from the
    // Proof, and on `claimed:true` retry the SAME request ONCE (with the cookie the server just set).
    // Any other 403, or a refused claim, is returned to the caller untouched — never a loop.
    function claimOnOwnerRefusal(pending, prepared, context, fetcher) {
      return Promise.resolve(pending).then(async (response) => {
        if (context.mode !== 'legacy' || !response || response.status !== 403) return response;
        let code = '';
        if (typeof response.clone === 'function') {
          const payload = await responsePayload(response.clone());
          code = safeCode(payload && (payload.code || payload.error));
        }
        if (code !== 'owner_session_required' || !isCurrentAccessContext(context)) return response;
        const claim = await claimLocalBrowserOnce();
        if (!claim || claim.claimed !== true || !isCurrentAccessContext(context)) return response;
        return fetcher(prepared.input, prepared.init);
      });
    }

    function installFetchWrapper() {
      if (!win || typeof win.fetch !== 'function' || wrappedFetch) return;
      wrappedFetch = function desktopOwnerFetch(input, init) {
        const context = captureAccessContext();
        const fetcher = context.originalFetch;
        return fetchWithOwnerCsrf(input, init, context, fetcher);
      };
      win.fetch = wrappedFetch;
    }

    async function handleResponseAuthFailure(response, context = captureAccessContext()) {
      if (!isCurrentAccessContext(context)) return;
      const status = Number(response && response.status) || 0;
      if (!isCurrentAccessContext(context)) return;
      let code = '';
      if (status === 403 && typeof response.clone === 'function') {
        const payload = await responsePayload(response.clone());
        if (!isCurrentAccessContext(context)) return;
        code = safeCode(payload && (payload.code || payload.error));
      }
      if (!isCurrentAccessContext(context)) return;
      return handleAuthFailure({ status, code }, context);
    }

    async function fetchJson(path, init = {}, epoch = accessEpoch, fetcher = originalFetch) {
      if (!isCurrentEpoch(epoch)) throw staleAccessError();
      const response = await fetcher(path, bootReadInit({ credentials: 'same-origin', ...init }, deps, win));
      if (!isCurrentEpoch(epoch)) throw staleAccessError();
      const payload = await responsePayload(response);
      if (!isCurrentEpoch(epoch)) throw staleAccessError();
      if (!response || !response.ok) throw makeHttpError(response && response.status, payload && (payload.code || payload.error));
      return payload || {};
    }

    function configuredStatus(payload) {
      return payload && (payload.configured === true || payload.enabled === true
        || payload.status === 'configured' || payload.availability === 'configured'
        || ['bound', 'unbound', 'unavailable'].includes(payload.state));
    }

    function loopbackIdentity(identity) {
      const auth = identity && identity.auth || {};
      if (auth.authenticated !== true || auth.source === OWNER_SOURCE) return false;
      return auth.isLoopback === true;
    }

    function verifiedDeviceIdentity(identity) {
      const auth = identity && identity.auth || {};
      return auth.authenticated === true
        && auth.source === DEVICE_SOURCE
        && !!boundedIdentifier(auth.deviceId);
    }

    function reportAsyncRequestError(error, context, ownerContext = activityContext || captureAccessContext()) {
      if (!isCurrentAccessContext(ownerContext)) return false;
      const status = Number(error && error.status) || 0;
      if (!isCurrentAccessContext(ownerContext)) return false;
      const code = safeCode(error && error.code);
      if (!isCurrentAccessContext(ownerContext)) return false;
      const safeError = { status, code, context };
      if (typeof deps.onRequestError === 'function') deps.onRequestError(safeError);
      if (!isCurrentAccessContext(ownerContext)) return false;
      if (status === 401 || status === 403 || status === 0 || status >= 500) handleAuthFailure(error, ownerContext);
      return true;
    }

    function submitActivity(ownerContext) {
      if (!isCurrentAccessContext(ownerContext)) return;
      Promise.resolve(fetchWithOwnerCsrf('/api/auth/owner/activity', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      }, ownerContext, ownerContext.originalFetch, false)).then((response) => {
        if (!isCurrentAccessContext(ownerContext)) return;
        if (!response || !response.ok) {
          void responsePayload(response).then((payload) => {
            if (!isCurrentAccessContext(ownerContext)) return;
            reportAsyncRequestError(makeHttpError(response && response.status, payload && (payload.code || payload.error)), 'activity', ownerContext);
          });
        }
      }, (error) => reportAsyncRequestError(error, 'activity', ownerContext));
    }

    function startActivityTracking(ownerContext = captureAccessContext()) {
      const doc = win && win.document;
      if (!doc || !isCurrentAccessContext(ownerContext) || ownerContext.mode !== 'owner') return;
      stopActivityTracking();
      activityContext = ownerContext;
      lastActivitySentAt = 0;
      const handler = (event) => {
        if (!isCurrentAccessContext(ownerContext) || activityContext !== ownerContext
          || !event || event.isTrusted !== true || doc.visibilityState === 'hidden' || mode !== 'owner') return;
        const now = Date.now();
        const elapsed = now - lastActivitySentAt;
        if (elapsed >= ACTIVITY_INTERVAL_MS) {
          lastActivitySentAt = now;
          submitActivity(ownerContext);
          return;
        }
        if (activityTimer !== null) return;
        const timer = { ownerContext, handle: null };
        activityTimer = timer;
        timer.handle = (win.setTimeout || setTimeout)(() => {
          if (activityTimer !== timer) return;
          activityTimer = null;
          if (!isCurrentAccessContext(ownerContext) || activityContext !== ownerContext
            || doc.visibilityState === 'hidden' || mode !== 'owner') return;
          lastActivitySentAt = Date.now();
          submitActivity(ownerContext);
        }, ACTIVITY_INTERVAL_MS - elapsed);
      };
      activityHandler = handler;
      for (const type of ['pointerdown', 'keydown', 'input']) doc.addEventListener(type, handler, { passive: true });
    }

    function stopActivityTracking(expectedContext = null) {
      if (expectedContext && activityContext !== expectedContext) return false;
      const doc = win && win.document;
      const timer = activityTimer;
      if (timer !== null) {
        if (activityTimer === timer) activityTimer = null;
        (win.clearTimeout || clearTimeout)(timer.handle);
      }
      const handler = activityHandler;
      if (doc && handler) {
        for (const type of ['pointerdown', 'keydown', 'input']) doc.removeEventListener(type, handler);
      }
      activityHandler = null;
      activityContext = null;
      return true;
    }

    function enterLegacyAccess(epoch = accessEpoch) {
      if (!isCurrentEpoch(epoch)) throw staleAccessError();
      stopActivityTracking();
      if (!isCurrentEpoch(epoch)) throw staleAccessError();
      identityGeneration += 1;
      mode = 'legacy';
      csrfToken = '';
      ownerSessionId = '';
      displayLabel = '';
      ticketProtocols = null;
      ownerMutationBlocked = false;
      terminalNotified = false;
      deviceTerminalNotified = false;
      // Legacy (loopback) is a FIRST-CLASS mode for auto-claim — wrap the page's fetch so an
      // owner-gated 403 `owner_session_required` can mint the credential (claimOnOwnerRefusal). Every
      // other request is passed through unchanged.
      installFetchWrapper();
      return { mode };
    }

    async function mintTicket(ownerContext = captureAccessContext()) {
      if (!isCurrentAccessContext(ownerContext)) throw staleAccessError();
      const headerInit = { 'Content-Type': 'application/json' };
      if (ownerContext.mode === 'owner') headerInit['X-CTM-CSRF'] = ownerContext.csrfToken;
      const headers = new (win.Headers || globalThis.Headers)(headerInit);
      const response = await ownerContext.originalFetch('/api/auth/ws-ticket', {
        method: 'POST', credentials: 'same-origin', headers, body: '{}',
      });
      if (!isCurrentAccessContext(ownerContext)) throw staleAccessError();
      const payload = await responsePayload(response);
      if (!isCurrentAccessContext(ownerContext)) throw staleAccessError();
      if (!response || !response.ok) throw makeHttpError(response && response.status, payload && (payload.code || payload.error));
      if (ownerMutationBlocked) {
        throw ownerContext.mode === 'device' ? deviceMutationBlockedError() : makeHttpError(403, 'owner_session_required');
      }
      const ticket = String(payload && (payload.ticket || payload.wsTicket) || '');
      if (!ticket || ticket.length > 1024 || /\s/u.test(ticket)) {
        throw makeHttpError(502, ownerContext.mode === 'device' ? 'device_ticket_unavailable' : 'owner_ticket_unavailable');
      }
      if (!isCurrentAccessContext(ownerContext)) throw staleAccessError();
      ticketProtocols = ['ctm-ws-ticket', `ctm-ticket.${ticket}`];
      return true;
    }

    async function prepareDeviceAccess(epoch) {
      if (!isCurrentEpoch(epoch)) throw staleAccessError();
      stopActivityTracking();
      ticketProtocols = null;
      csrfToken = '';
      ownerSessionId = '';
      displayLabel = '';
      ownerMutationBlocked = false;
      terminalNotified = false;
      deviceTerminalNotified = false;
      identityGeneration += 1;
      mode = 'device';
      installFetchWrapper();
      const deviceContext = captureAccessContext();
      try {
        await mintTicket(deviceContext);
        if (!isCurrentEpoch(epoch) || !isCurrentAccessContext(deviceContext)) throw staleAccessError();
        if (ownerMutationBlocked) throw deviceMutationBlockedError();
      }
      catch (error) {
        if (!isCurrentEpoch(epoch) || !isCurrentAccessContext(deviceContext)) throw staleAccessError();
        handleAuthFailure(error, deviceContext);
        throw error;
      }
      if (!isCurrentEpoch(epoch) || !isCurrentAccessContext(deviceContext)) throw staleAccessError();
      if (typeof deps.onDeviceReady === 'function') deps.onDeviceReady();
      if (!isCurrentEpoch(epoch) || !isCurrentAccessContext(deviceContext)) throw staleAccessError();
      return { mode };
    }

    function prepareDesktopAccess() {
      if (preparing) return preparing;
      // Without the shared policy, "bad ticket" cannot be told from "bad credential" —
      // preparation fails closed instead of classifying with an older vocabulary.
      if (!AUTH_RECOVERY_POLICY) {
        return Promise.reject(Object.assign(
          new Error('Auth recovery policy is unavailable'),
          { status: 503, code: 'auth_policy_unavailable' },
        ));
      }
      const epoch = ++accessEpoch;
      const fetcher = originalFetch;
      stopActivityTracking();
      ticketProtocols = null;
      const attempt = (async () => {
        let status;
        try {
          status = await fetchJson('/api/auth/owner/status', {}, epoch, fetcher);
        } catch (statusError) {
          if (!isCurrentEpoch(epoch)) throw staleAccessError();
          let identity;
          try {
            identity = await fetchJson('/api/auth/me', {}, epoch, fetcher);
          } catch (identityError) {
            if (!isCurrentEpoch(epoch)) throw staleAccessError();
            handleAuthFailure(identityError);
            if (!isCurrentEpoch(epoch)) throw staleAccessError();
            throw identityError;
          }
          if (!isCurrentEpoch(epoch)) throw staleAccessError();
          if (verifiedDeviceIdentity(identity)) return prepareDeviceAccess(epoch);
          if (loopbackIdentity(identity)) {
            return enterLegacyAccess(epoch);
          }
          handleAuthFailure(statusError);
          if (!isCurrentEpoch(epoch)) throw staleAccessError();
          throw statusError;
        }
        if (!isCurrentEpoch(epoch)) throw staleAccessError();
        if (!configuredStatus(status)) {
          try {
            const identity = await fetchJson('/api/auth/me', {}, epoch, fetcher);
            if (!isCurrentEpoch(epoch)) throw staleAccessError();
            if (verifiedDeviceIdentity(identity)) return prepareDeviceAccess(epoch);
          } catch (identityError) {
            if (!isCurrentEpoch(epoch)) throw staleAccessError();
            if (identityError && (Number(identityError.status) === 401 || Number(identityError.status) === 403)) {
              // This browser holds no desktop credential. On the CTM box the kernel
              // proof mints one with no ceremony, so claim ONCE and re-read; OFF the box the claim is
              // refused and the pairing flip below is byte-for-byte the one callers already see.
              const claim = await claimLocalBrowserOnce();
              if (!isCurrentEpoch(epoch)) throw staleAccessError();
              if (claim && claim.claimed === true) {
                let claimedIdentity = null;
                try { claimedIdentity = await fetchJson('/api/auth/me', {}, epoch, fetcher); }
                catch { /* expected: a claim the re-read cannot confirm falls through to the pairing flip below. */ claimedIdentity = null; }
                if (!isCurrentEpoch(epoch)) throw staleAccessError();
                if (verifiedDeviceIdentity(claimedIdentity)) return prepareDeviceAccess(epoch);
                if (loopbackIdentity(claimedIdentity) || (claimedIdentity && claimedIdentity.auth && claimedIdentity.auth.authenticated === true)) {
                  return enterLegacyAccess(epoch);
                }
              }
              // With Microsoft owner sign-in unconfigured, a browser holding no credential has
              // no Microsoft path to take — the pairing flow is the ONE action that can succeed. The page
              // opts in through this hook; with no hook the owner sign-in banner is unchanged, and either
              // way the rejection below is the same one callers already see.
              if (typeof deps.onPairingRequired === 'function') {
                deps.onPairingRequired({ code: safeCode(identityError.code) || 'missing_token' });
              } else {
                handleAuthFailure(identityError);
              }
              if (!isCurrentEpoch(epoch)) throw staleAccessError();
              throw identityError;
            }
          }
          if (!isCurrentEpoch(epoch)) throw staleAccessError();
          return enterLegacyAccess(epoch);
        }
        let identity;
        try {
          identity = await fetchJson('/api/auth/me', {}, epoch, fetcher);
        } catch (error) {
          if (!isCurrentEpoch(epoch)) throw staleAccessError();
          handleAuthFailure(error);
          if (!isCurrentEpoch(epoch)) throw staleAccessError();
          throw error;
        }
        if (!isCurrentEpoch(epoch)) throw staleAccessError();
        const auth = identity && identity.auth || {};
        if (verifiedDeviceIdentity(identity)) return prepareDeviceAccess(epoch);
        if (auth.source !== OWNER_SOURCE) {
          if (auth.authenticated === true) {
            return enterLegacyAccess(epoch);
          }
          const error = makeHttpError(401, 'owner_session_required');
          handleAuthFailure(error);
          if (!isCurrentEpoch(epoch)) throw staleAccessError();
          throw error;
        }
        let session;
        try {
          session = await fetchJson('/api/auth/owner/session', {}, epoch, fetcher);
        } catch (error) {
          if (!isCurrentEpoch(epoch)) throw staleAccessError();
          handleAuthFailure(error);
          if (!isCurrentEpoch(epoch)) throw staleAccessError();
          throw error;
        }
        if (!isCurrentEpoch(epoch)) throw staleAccessError();
        csrfToken = String(session.csrfToken || '');
        ownerSessionId = String(session.sessionId || '');
        displayLabel = String(session.displayLabel || '').slice(0, MAX_DISPLAY_LABEL);
        if (!csrfToken || !ownerSessionId) {
          const error = makeHttpError(503, 'owner_session_unavailable');
          handleAuthFailure(error);
          if (!isCurrentEpoch(epoch)) throw staleAccessError();
          throw error;
        }
        mode = 'owner';
        ownerMutationBlocked = false;
        terminalNotified = false;
        deviceTerminalNotified = false;
        identityGeneration += 1;
        stopActivityTracking();
        if (!isCurrentEpoch(epoch)) throw staleAccessError();
        const ownerContext = captureAccessContext();
        if (typeof deps.onOwnerReady === 'function') deps.onOwnerReady({ displayLabel });
        if (!isCurrentEpoch(epoch) || !isCurrentAccessContext(ownerContext)) throw staleAccessError();
        installFetchWrapper();
        startActivityTracking(ownerContext);
        try { await mintTicket(ownerContext); }
        catch (error) {
          if (!isCurrentEpoch(epoch) || !isCurrentAccessContext(ownerContext)) throw staleAccessError();
          handleAuthFailure(error, ownerContext);
          if (!isCurrentEpoch(epoch) || !isCurrentAccessContext(ownerContext)) throw staleAccessError();
          throw error;
        }
        if (!isCurrentEpoch(epoch) || !isCurrentAccessContext(ownerContext)) throw staleAccessError();
        return { mode };
      })();
      preparing = attempt;
      attempt.then(() => {
        if (preparing === attempt) preparing = null;
      }, () => {
        if (preparing === attempt) preparing = null;
      });
      return attempt;
    }

    async function prepareReconnect() {
      if (ownerMutationBlocked) return { retry: false, mode };
      if (mode !== 'owner' && mode !== 'device') return { mode };
      const ownerContext = captureAccessContext();
      ticketProtocols = null;
      await mintTicket(ownerContext);
      if (!isCurrentAccessContext(ownerContext)) throw staleAccessError();
      if (ownerMutationBlocked) {
        throw ownerContext.mode === 'device' ? deviceMutationBlockedError() : makeHttpError(403, 'owner_session_required');
      }
      if (!isCurrentAccessContext(ownerContext)) throw staleAccessError();
      if (ownerContext.mode === 'device' && typeof deps.onDeviceReady === 'function') deps.onDeviceReady();
      if (!isCurrentAccessContext(ownerContext)) throw staleAccessError();
      return { mode: ownerContext.mode };
    }

    function openWebSocket(options = {}) {
      if (ownerMutationBlocked) throw mode === 'device' ? deviceMutationBlockedError() : makeHttpError(403, 'owner_session_required');
      const WebSocketCtor = deps.WebSocket || (win && win.WebSocket);
      if (typeof WebSocketCtor !== 'function') throw new Error('WebSocket is unavailable');
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const baseUrl = `${proto}//${location.host}`;
      // Capabilities ride the upgrade
      // URL (`?caps=a,b`) — the browser lane's half of the same declaration the hub's peer dials make in
      // `x-ctm-caps`. Absent/empty `options.caps` adds nothing at all, so an untouched caller is
      // byte-identical to today (compatibility is by negotiation, never by a flag).
      const capsQuery = Array.isArray(options.caps) && options.caps.length
        ? `caps=${encodeURIComponent(options.caps.join(','))}` : '';
      if (mode === 'owner' || mode === 'device') {
        if (!ticketProtocols) throw new Error(mode === 'owner' ? 'Owner websocket ticket has not been prepared' : 'Device websocket ticket has not been prepared');
        const protocols = ticketProtocols;
        ticketProtocols = null;
        return watchProtectedSocketClose(new WebSocketCtor(`${baseUrl}/${capsQuery ? `?${capsQuery}` : ''}`, protocols));
      }
      const token = options.legacyToken == null ? legacyToken : String(options.legacyToken || '');
      return new WebSocketCtor(`${baseUrl}?token=${token}${capsQuery ? `&${capsQuery}` : ''}`);
    }

    // (integration without a caller edit): this module is the ONE socket creation owner, so the
    // 4001/4004 close is classified HERE. It only ADDS a listener — the caller's own onclose and its
    // coordinator keep owning retry — and a late close from a socket that was already replaced is not
    // this identity's failure.
    let currentProtectedSocket = null;
    function watchProtectedSocketClose(socket) {
      if (!socket || typeof socket.addEventListener !== 'function') return socket;
      const context = captureAccessContext();
      currentProtectedSocket = socket;
      socket.addEventListener('close', (event) => {
        if (socket !== currentProtectedSocket) return;
        currentProtectedSocket = null;
        if (!isCurrentAccessContext(context)) return;
        recordDesktopAuthEvent('socket-close', {
          wsCode: Number(event && event.code) || 0,
          code: AUTH_RECOVERY_POLICY ? AUTH_RECOVERY_POLICY.normalizeAuthCode(String(event && event.reason || '')) : '',
        });
        handleSocketAuthClose(event);
      });
      return socket;
    }

    // ONE shared policy decides, with no enum table here — 401/4001/4004 verify, any 403
    // is denied (principal kept), 0/429/5xx retry. Only the raw verdict is terminal/missing, and that
    // routing lives in applyVerificationVerdict.
    function handleAuthFailure(error, expectedContext = null) {
      if (expectedContext && !isCurrentAccessContext(expectedContext)) {
        return { retry: false, terminal: false, stale: true };
      }
      if (ownerMutationBlocked) return { retry: false, terminal: true };
      const status = Number(error && error.status) || 0;
      const code = safeCode(error && error.code);
      const verdict = AUTH_RECOVERY_POLICY
        ? AUTH_RECOVERY_POLICY.classifyAuthSignal({ status, code })
        : { kind: 'retry', code: 'auth_policy_unavailable' };
      if (verdict.kind === 'verify') {
        // The raw read reports its own transport failure; only an EXCEPTION (a throwing callback) reaches
        // here, and only for the context this failure belongs to — a newer principal is never affected.
        const context = expectedContext || captureAccessContext();
        // The read classifies; this caller applies the verdict (once per result, fence re-checked) and
        // owns BOTH exception paths, so a raw read on its own never routes and never blocks:
        //   - a rejected read is availability (one bounded retry report, current context only);
        //   - the final catch observes a throw from EITHER the application or the read-rejection handler
        //     and answers with a bounded fixed-text diagnostic — never a second retry, never a re-invoked
        //     callback. Application stays on the direct `.then`, so the causal ordering is unchanged.
        verifyIdentity()
          .then(applyVerificationResult, () => { if (isCurrentAccessContext(context)) reportVerificationFailure(''); })
          .catch(() => {
            if (!isCurrentAccessContext(context)) return;
            if (typeof deps.onRequestError === 'function') {
              deps.onRequestError({ status: 0, code: 'auth_recovery_callback_failed', context: 'auth-recovery' });
            }
          });
        return { retry: true, terminal: false, verifying: true };
      }
      if (verdict.kind === 'denied') return { retry: false, terminal: false, denied: true };
      if (verdict.kind === 'retry') {
        const callback = mode === 'device' ? deps.onDeviceRetryableFailure : deps.onRetryableFailure;
        const fallback = mode === 'device' ? 'device_auth_unavailable' : 'owner_auth_unavailable';
        if (typeof callback === 'function') callback({ code: safeCode(verdict.code) || code || fallback });
        return { retry: true, terminal: false };
      }
      return { retry: false, terminal: false };
    }

    // (desktop close integration): the ONE entry point a socket close needs — 4001/4004 verify
    // through the same raw read and routing; any other code is simply not an auth failure.
    function handleSocketAuthClose(event) {
      const verdict = AUTH_RECOVERY_POLICY
        ? AUTH_RECOVERY_POLICY.classifyAuthSignal({ socketCode: Number(event && event.code) || 0 })
        : { kind: 'retry', code: 'auth_policy_unavailable' };
      if (verdict.kind !== 'verify') return { retry: false, terminal: false };
      return handleAuthFailure({ status: 401, code: AUTH_RECOVERY_POLICY.normalizeAuthCode(String(event && event.reason || '')) });
    }

    async function logout() {
      if (mode !== 'owner') return false;
      const ownerContext = captureAccessContext();
      if (!isCurrentAccessContext(ownerContext)) return false;
      const headers = { 'Content-Type': 'application/json', 'X-CTM-CSRF': ownerContext.csrfToken };
      let response;
      try {
        response = await ownerContext.originalFetch('/api/auth/microsoft/logout', { method: 'POST', credentials: 'same-origin', headers, body: '{}' });
      } catch { /* expected: network failure is reduced to the bounded logout error hook below. */
        if (!isCurrentAccessContext(ownerContext)) return false;
        if (typeof deps.onLogoutError === 'function') deps.onLogoutError({ code: 'owner_auth_unavailable' });
        return false;
      }
      if (!isCurrentAccessContext(ownerContext)) return false;
      if (!response || response.status !== 204) {
        if (response && (response.status === 401 || response.status === 403)) handleAuthFailure(response, ownerContext);
        else if (isCurrentAccessContext(ownerContext) && typeof deps.onLogoutError === 'function') deps.onLogoutError({ code: 'owner_auth_unavailable' });
        return false;
      }
      if (!isCurrentAccessContext(ownerContext)) return false;
      accessEpoch += 1;
      identityGeneration += 1;
      const logoutEpoch = accessEpoch;
      preparing = null;
      stopActivityTracking();
      ownerMutationBlocked = true;
      mode = 'legacy';
      csrfToken = '';
      ownerSessionId = '';
      displayLabel = '';
      ticketProtocols = null;
      if (wrappedFetch && win && win.fetch === wrappedFetch) win.fetch = originalFetch;
      wrappedFetch = null;
      if (typeof deps.onLogout === 'function') deps.onLogout();
      if (!isCurrentEpoch(logoutEpoch)) return true;
      const target = `/owner-login.html?code=signed_out&return_to=${encodeURIComponent(safeReturnPath(location.pathname === '/setup.html' ? '/setup.html' : '/'))}`;
      if (win.location && typeof win.location.assign === 'function') win.location.assign(target);
      else if (win.location) win.location.href = target;
      return true;
    }

    async function start(options = {}) {
      await prepareDesktopAccess();
      const socket = typeof options.connect === 'function' ? options.connect() : undefined;
      const pending = [];
      if (Array.isArray(options.independent)) {
        for (const work of options.independent) if (typeof work === 'function') pending.push(Promise.resolve().then(work));
      }
      if (typeof options.loadPreferences === 'function') pending.push(Promise.resolve().then(options.loadPreferences));
      await Promise.all(pending);
      return socket;
    }

    function ownerSetupIsLoopback() {
      const hostname = String(location.hostname || '').toLowerCase();
      return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
    }

    async function ownerSetupRequest(path, init = {}) {
      const ownerContext = captureAccessContext();
      const fetcher = ownerContext.originalFetch;
      const response = await fetchWithOwnerCsrf(path, { credentials: 'same-origin', ...init }, ownerContext, fetcher, false);
      if (!isCurrentAccessContext(ownerContext)) throw staleAccessError();
      const payload = await responsePayload(response);
      if (!isCurrentAccessContext(ownerContext)) throw staleAccessError();
      if (!response || !response.ok) {
        const error = makeHttpError(response && response.status, payload && (payload.code || payload.error));
        if ((error.status === 401 || error.status === 403) && isCurrentAccessContext(ownerContext)) {
          handleAuthFailure(error, ownerContext);
        }
        if (!isCurrentAccessContext(ownerContext)) throw staleAccessError();
        throw error;
      }
      return payload || {};
    }

    function setOwnerSetupStatus(message, state) {
      const status = win.document && win.document.getElementById('setup-owner-access-status');
      const badge = win.document && win.document.getElementById('setup-owner-access-state');
      const dot = win.document && win.document.getElementById('setup-owner-access-dot');
      if (status) status.textContent = String(message || '');
      if (badge) badge.textContent = String(state || 'Unknown');
      if (dot) {
        dot.classList.remove('ok', 'missing', 'checking');
        dot.classList.add(state === 'Bound' ? 'ok' : (state === 'Checking…' ? 'checking' : 'missing'));
      }
    }

    function ownerSetupFailureMessage(error) {
      if (error && error.code === 'owner_generation_conflict') return 'Owner configuration changed. Refresh candidates before continuing.';
      if (Number(error && error.status) >= 500) return 'Owner access is temporarily unavailable. Try again shortly.';
      return 'Owner access could not be updated. Refresh the status and try again.';
    }

    function renderOwnerSetupCandidates() {
      const doc = win.document;
      const select = doc && doc.getElementById('setup-owner-candidate');
      const bind = doc && doc.getElementById('setup-owner-bind');
      const unbind = doc && doc.getElementById('setup-owner-unbind');
      const startEnrollment = doc && doc.getElementById('setup-owner-enrollment-start');
      const note = doc && doc.getElementById('setup-owner-binding-note');
      if (!select) return;
      const selectedCandidateId = select.value;
      while (select.firstChild) select.removeChild(select.firstChild);
      const emptyOption = doc.createElement('option');
      emptyOption.value = '';
      emptyOption.textContent = 'No candidate selected';
      select.appendChild(emptyOption);
      ownerSetupCandidates.forEach((candidate) => {
        const candidateId = String(candidate && candidate.candidateId || '');
        const fingerprint = String(candidate && candidate.identityFingerprint || '');
        if (!boundedIdentifier(candidateId) || !/^[a-f0-9]{64}$/iu.test(fingerprint)) return;
        const option = doc.createElement('option');
        option.value = candidateId;
        const label = String(candidate.displayLabel || 'Verified Microsoft candidate').replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, MAX_DISPLAY_LABEL);
        option.textContent = `${label} · ${candidateId} · ${fingerprint.slice(0, 16)}`; /* machine-id-ok: the owner-setup security verification line — the candidate id and key fingerprint ARE the proof the owner compares */
        select.appendChild(option);
      });
      if (selectedCandidateId && Array.from(select.options).some((option) => option.value === selectedCandidateId)) {
        select.value = selectedCandidateId;
      }
      if (!select.dataset.ownerAccessListener) {
        select.addEventListener('change', updateOwnerSetupBindButton);
        select.dataset.ownerAccessListener = '1';
      }
      const hasGeneration = Number.isSafeInteger(ownerSetupGeneration) && ownerSetupGeneration >= 0;
      const state = String(ownerSetupStatus && ownerSetupStatus.state || '');
      if (startEnrollment) startEnrollment.disabled = !hasGeneration || state !== 'unbound';
      if (bind) bind.disabled = !hasGeneration || state !== 'unbound' || !select.value;
      if (unbind) {
        unbind.hidden = state !== 'bound';
        unbind.style.display = state === 'bound' ? '' : 'none';
        unbind.disabled = !hasGeneration;
      }
      if (note) note.textContent = hasGeneration
        ? (ownerSetupCandidates.length ? 'Choose a candidate by its verified label, ID, and identity fingerprint. The local operator must make this selection.' : 'No verified candidates are waiting for approval.')
        : 'This CTM runtime did not return binding.generation with local candidates. Binding actions remain disabled until the runtime supplies it.';
      select.disabled = !hasGeneration || ownerSetupCandidates.length === 0;
    }

    function updateOwnerSetupBindButton() {
      const select = win.document && win.document.getElementById('setup-owner-candidate');
      const bind = win.document && win.document.getElementById('setup-owner-bind');
      const validGeneration = Number.isSafeInteger(ownerSetupGeneration) && ownerSetupGeneration >= 0;
      const unbound = String(ownerSetupStatus && ownerSetupStatus.state || '') === 'unbound';
      if (bind) bind.disabled = !validGeneration || !unbound || !select || !select.value;
    }

    async function loadMicrosoftOwnerAccess() {
      if (ownerSetupLoading) return ownerSetupLoading;
      const doc = win.document;
      const local = doc && doc.getElementById('setup-owner-access-local');
      const remoteAccount = doc && doc.getElementById('setup-owner-access-account');
      const guidance = doc && doc.getElementById('setup-owner-access-guidance');
      if (!local) return null;
      setOwnerSetupStatus('Checking Microsoft owner configuration…', 'Checking…');
      ownerSetupLoading = (async () => {
        try {
          const status = await ownerSetupRequest('/api/auth/owner/status');
          ownerSetupStatus = status;
          const state = String(status.state || (status.configured === true || status.enabled === true ? 'configured' : 'unconfigured'));
          const labels = { bound: 'Bound', unbound: 'Unbound', unavailable: 'Unavailable', unconfigured: 'Not configured' };
          const messages = {
            bound: 'Microsoft owner sign-in is ready. The owner binding is active.',
            unbound: 'Owner sign-in is configured and waiting for the local operator to bind a verified candidate.',
            unavailable: 'Owner sign-in is configured but currently unavailable. Check the CTM host configuration and service status.',
            unconfigured: 'Microsoft owner sign-in is not configured on this CTM host.',
          };
          setOwnerSetupStatus(messages[state] || 'Microsoft owner access status is available.', labels[state] || 'Configured');
          if (guidance) guidance.style.display = state === 'unconfigured' || state === 'unavailable' ? '' : 'block';
          const remoteOwner = mode === 'owner' && !ownerSetupIsLoopback();
          if (mode === 'owner' && remoteAccount) {
            const accountLabel = doc.getElementById('setup-owner-access-label');
            if (accountLabel) accountLabel.textContent = displayLabel || 'Microsoft owner';
            remoteAccount.hidden = false;
            remoteAccount.style.display = 'flex';
          }
          if (remoteOwner || !ownerSetupIsLoopback() || state === 'unconfigured' || state === 'unavailable') {
            local.hidden = true;
            local.style.display = 'none';
            return status;
          }
          const candidates = await ownerSetupRequest('/api/setup/microsoft-owner/candidates');
          const binding = candidates.binding && typeof candidates.binding === 'object' ? candidates.binding : null;
          ownerSetupGeneration = binding && Number.isSafeInteger(binding.generation) && binding.generation >= 0
            ? binding.generation : null;
          ownerSetupCandidates = Array.isArray(candidates.candidates) ? candidates.candidates : [];
          local.hidden = false;
          local.style.display = 'block';
          renderOwnerSetupCandidates();
          return status;
        } catch (error) {
          local.hidden = true;
          local.style.display = 'none';
          setOwnerSetupStatus(ownerSetupFailureMessage(error), Number(error && error.status) >= 500 ? 'Unavailable' : 'Local access only');
          if (guidance) guidance.style.display = 'block';
          return null;
        }
      })();
      try { return await ownerSetupLoading; }
      finally { ownerSetupLoading = null; }
    }

    async function startMicrosoftOwnerEnrollment() {
      if (!Number.isSafeInteger(ownerSetupGeneration) || ownerSetupGeneration < 0) return;
      const button = win.document.getElementById('setup-owner-enrollment-start');
      if (button) button.disabled = true;
      try {
        const result = await ownerSetupRequest('/api/setup/microsoft-owner/enrollment', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedGeneration: ownerSetupGeneration }),
        });
        const startUrl = new URL(String(result.startUrl || ''), location.origin);
        if (startUrl.protocol !== 'https:' || startUrl.pathname !== '/api/auth/microsoft/start'
          || !boundedIdentifier(startUrl.searchParams.get('enrollmentId'))) throw new Error('Enrollment link unavailable');
        const link = win.document.getElementById('setup-owner-enrollment-link');
        if (link) { link.href = startUrl.href; link.hidden = false; link.style.display = 'inline-block'; }
        const note = win.document.getElementById('setup-owner-binding-note');
        if (note) note.textContent = 'Enrollment created. Open the sign-in link, then refresh candidates after Microsoft verification.';
      } catch (error) {
        const note = win.document.getElementById('setup-owner-binding-note');
        if (note) note.textContent = ownerSetupFailureMessage(error);
      } finally {
        if (button) button.disabled = !Number.isSafeInteger(ownerSetupGeneration) || ownerSetupGeneration < 0
          || String(ownerSetupStatus && ownerSetupStatus.state) !== 'unbound';
      }
    }

    async function bindMicrosoftOwner() {
      const select = win.document.getElementById('setup-owner-candidate');
      const candidate = ownerSetupCandidates.find((item) => item.candidateId === (select && select.value));
      if (!candidate || !boundedIdentifier(candidate.enrollmentId)
        || !Number.isSafeInteger(ownerSetupGeneration) || ownerSetupGeneration < 0) return;
      try {
        await ownerSetupRequest('/api/setup/microsoft-owner/bind', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedGeneration: ownerSetupGeneration, enrollmentId: candidate.enrollmentId, candidateId: candidate.candidateId }),
        });
        await loadMicrosoftOwnerAccess();
      } catch (error) {
        const note = win.document.getElementById('setup-owner-binding-note');
        if (note) note.textContent = ownerSetupFailureMessage(error);
      }
    }

    async function unbindMicrosoftOwner() {
      if (!Number.isSafeInteger(ownerSetupGeneration) || !win.confirm('Unbind the current Microsoft owner? Existing owner sessions will be revoked.')) return;
      try {
        await ownerSetupRequest('/api/setup/microsoft-owner/binding', {
          method: 'DELETE', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedGeneration: ownerSetupGeneration }),
        });
        await loadMicrosoftOwnerAccess();
      } catch (error) {
        const note = win.document.getElementById('setup-owner-binding-note');
        if (note) note.textContent = ownerSetupFailureMessage(error);
      }
    }

    const access = {
      configure,
      captureRequestContext,
      prepareRequest,
      prepareDesktopAccess,
      prepareReconnect,
      // Integration: the ONE owner-login URL builder. The module already owns the code and
      // return-path vocabularies (safeCode/safeReturnPath) and the live Location it configured, so
      // the desktop page renders the href this returns instead of re-deriving the policy itself.
      ownerLoginHref: (code) => {
        const normalized = safeCode(code) || 'owner_session_expired';
        const returnTo = safeReturnPath(location && location.pathname);
        return `/owner-login.html?code=${encodeURIComponent(normalized)}&return_to=${encodeURIComponent(returnTo)}`;
      },
      openWebSocket,
      handleAuthFailure,
      // (desktop close integration): the ONE entry point a socket close needs — see
      // watchProtectedSocketClose, which every protected socket is registered with.
      handleSocketAuthClose,
      verifyIdentity,
      // The loopback auto-claim.
      // Resolves the claim body `{ok, claimed, reason}` (single-flight, never throws) so a UI site
      // can drive the claim itself; the automatic path (claimLocalBrowserOnce) is one attempt per load.
      claimLocalBrowser,
      // The verdict's OWN fence, for a consumer that applies it later than the read.
      isIdentityCurrent: (result) => isCurrentFence(result),
      hasAuthRecoveryPolicy: () => !!AUTH_RECOVERY_POLICY,
      logout,
      start,
      isOwnerActive: () => mode === 'owner',
      getPrincipalKind: () => mode,
      isMutationBlocked: () => ownerMutationBlocked,
      getRawFetch: () => originalFetch,
      getDiagnosticTransport: () => mode === 'owner' && !ownerMutationBlocked && csrfToken
        ? { reportUrl: '/api/diagnostics/client-health', pingUrl: '/api/diagnostics/client-health/ping', headers: { 'X-CTM-CSRF': csrfToken } }
        : null,
      getDisplayLabel: () => displayLabel,
      loadMicrosoftOwnerAccess,
      startMicrosoftOwnerEnrollment,
      bindMicrosoftOwner,
      unbindMicrosoftOwner,
      safeReturnPath,
      ownerLoginMessage,
      createReconnectCoordinator,
    };
    configure(initialDeps);
    return access;
  }

  function createReconnectCoordinator(options = {}) {
    const schedule = options.setTimeout || setTimeout;
    const cancel = options.clearTimeout || clearTimeout;
    const now = options.now || Date.now;
    const maxBackoffMs = Math.max(1, Number(options.maxBackoffMs) || 30_000);
    const helloTimeoutMs = Math.max(1, Number(options.helloTimeoutMs) || 15_000);
    const pollMs = Math.max(1, Number(options.pollMs) || 100);
    let running = false;
    let attempts = 0;
    let generation = 0;
    let timerRecord = null;
    let candidateRecord = null;

    function isCurrent(token) { return running && token === generation; }

    function delayValue(value) {
      const delay = Number(value);
      return Number.isFinite(delay) ? Math.max(0, Math.min(maxBackoffMs, delay)) : 0;
    }

    function cancelTimer(token = generation) {
      const record = timerRecord;
      if (!record || record.generation !== token) return false;
      timerRecord = null;
      cancel(record.id);
      return true;
    }

    function setTimer(token, fn, delay) {
      if (!isCurrent(token)) return false;
      cancelTimer(token);
      const record = { generation: token, id: null };
      timerRecord = record;
      record.id = schedule(() => {
        if (!isCurrent(token) || timerRecord !== record) return;
        timerRecord = null;
        fn(token);
      }, delayValue(delay));
      return true;
    }

    function retire(token) {
      if (!isCurrent(token)) return false;
      running = false;
      generation += 1;
      cancelTimer(token);
      return true;
    }

    function stop() {
      const token = generation;
      if (running) {
        running = false;
        generation += 1;
      } else {
        generation += 1;
      }
      cancelTimer(token);
      // Stopping the coordinator means this client is not keeping a reconnect
      // ladder of its own: nothing here will adopt another socket. A transport
      // still reporting READY would then be stale, and its own close path cannot
      // correct it — the caller tears the socket down by retiring the private
      // lease, and a retired lease no longer owns that socket, so the WS onclose
      // that would normally emit `socket-closed` is dropped. Collapse the state
      // here, where the decision to stop is made. `socket-closed` is a no-op
      // unless the transport is CONNECTING/READY, so a transport that is already
      // down is unaffected and a later connect() still moves it to READY.
      if (typeof options.transportTransition === 'function') {
        try { options.transportTransition({ type: 'socket-closed' }); }
        catch { /* expected: a transport reducer failure cannot change the stop outcome */ }
      }
      return true;
    }

    function retryAfterFailure(error, token) {
      if (!isCurrent(token)) return;
      const decision = typeof options.handleAuthFailure === 'function'
        ? options.handleAuthFailure(error)
        : { retry: !error || ![401, 403].includes(Number(error.status)) };
      if (!isCurrent(token)) return;
      if (!decision || decision.retry !== true) {
        if (!retire(token)) return;
        if (typeof options.onStopped === 'function') options.onStopped(error);
        return;
      }
      const snapshot = typeof options.transitionDeadline === 'function' ? options.transitionDeadline() : null;
      if (!isCurrent(token)) return;
      setTimer(token, attempt, snapshot && snapshot.retryDelayMs);
    }

    function closeOwnedCandidate(record, code, reason) {
      if (!record || record.generation !== generation || candidateRecord !== record) return false;
      candidateRecord = null;
      try { record.candidate?.close?.(code, reason); }
      catch { /* expected: browser may reject closing the coordinator-owned socket. */ }
      return true;
    }

    function waitForReady(record, startedAt, token) {
      if (!isCurrent(token) || record.generation !== token || candidateRecord !== record) return;
      const candidate = record.candidate;
      const current = typeof options.isCurrent !== 'function' || options.isCurrent(candidate);
      if (!isCurrent(token) || candidateRecord !== record) return;
      if (candidate && !current) {
        closeOwnedCandidate(record, 4008, 'stale reconnect candidate');
        if (!isCurrent(token)) return;
        const snapshot = typeof options.transitionDeadline === 'function' ? options.transitionDeadline() : null;
        if (!isCurrent(token)) return;
        setTimer(token, attempt, snapshot && snapshot.retryDelayMs);
        return;
      }
      if (current && typeof options.isReady === 'function') {
        const ready = options.isReady(candidate);
        if (!isCurrent(token) || candidateRecord !== record) return;
        if (ready) {
          const reconnectedAttempts = attempts;
          candidateRecord = null;
          if (!retire(token)) return;
          if (typeof options.onReconnected === 'function') options.onReconnected(reconnectedAttempts);
          return;
        }
      }
      const closed = !candidate || (typeof options.isClosed === 'function' && options.isClosed(candidate));
      if (!isCurrent(token) || candidateRecord !== record) return;
      if (!closed && now() - startedAt < helloTimeoutMs) {
        setTimer(token, nextToken => waitForReady(record, startedAt, nextToken), pollMs);
        return;
      }
      if (candidate && !closed) closeOwnedCandidate(record, 4008, 'hello timeout');
      if (!isCurrent(token)) return;
      const snapshot = typeof options.transitionDeadline === 'function' ? options.transitionDeadline() : null;
      if (!isCurrent(token)) return;
      setTimer(token, attempt, snapshot && snapshot.retryDelayMs);
    }

    async function attempt(token) {
      if (!isCurrent(token)) return;
      attempts += 1;
      try {
        const prepared = typeof options.prepareReconnect === 'function' ? await options.prepareReconnect() : null;
        if (!isCurrent(token)) return;
        if (prepared && prepared.retry === false) {
          if (!retire(token)) return;
          if (typeof options.onStopped === 'function') options.onStopped(prepared);
          return;
        }
        const candidate = typeof options.connect === 'function' ? options.connect() : null;
        if (!isCurrent(token)) return;
        const record = { generation: token, candidate };
        candidateRecord = record;
        waitForReady(record, now(), token);
      } catch (error) {
        if (isCurrent(token)) retryAfterFailure(error, token);
      }
    }

    function start(snapshot = {}) {
      if (running) return false;
      running = true;
      const token = ++generation;
      attempts = 0;
      candidateRecord = null;
      setTimer(token, attempt, snapshot && snapshot.retryDelayMs);
      return true;
    }

    return { start, stop, isRunning: () => running, attempts: () => attempts };
  }

  return {
    createDesktopOwnerAccess,
    createReconnectCoordinator,
    safeReturnPath,
    ownerLoginMessage,
    boundedIdentifier,
  };
});
