(function(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && root.document) {
    // The browser global is the INSTANCE (its long-standing contract). The module API rides on it, so a
    // page that only has the global can reach the factories, the predicate and the witness constant.
    const instance = api.createMobilePrincipalAccess({ window: root });
    for (const key of Object.keys(api)) if (instance[key] === undefined) instance[key] = api[key];
    root.CTMMobilePrincipalAccess = instance;
  }
})(typeof window !== 'undefined' ? window : globalThis, function createMobilePrincipalAccessModule() {
  'use strict';

  const OWNER_SOURCE = 'microsoft-owner-session';
  // The phone's transient-auth witness (a subset witness, never a classifier: the policy must agree).
  // `private_verify_unavailable` is
  // the phone transport's own code for an identity verify that got no answer while the lease is still
  // current — a transient operation failure, so the detail read's quiet branch recognises it too.
  const TRANSIENT_AUTH_RETRY_CODES = new Set(['device_token_lookup_failed', 'private_verify_unavailable']);

  function createPreparationRetry(options) {
    let pending = null;
    const now = options.now || (() => Date.now());
    const scheduleTimer = options.setTimeout || setTimeout;
    const cancelTimer = options.clearTimeout || clearTimeout;
    function clear() {
      if (pending?.timer != null) cancelTimer(pending.timer);
      pending = null;
    }
    function isPending() {
      return !!(pending && pending.operation === options.getOperation() && !options.isReady());
    }
    function schedule(delayMs) {
      const operation = options.getOperation();
      if (!operation || options.isReady()) { clear(); return false; }
      clear();
      const delay = Math.min(2 ** 31 - 1, Math.max(0, Number(delayMs) || 0));
      const record = { operation, at: now() + delay, timer: null };
      pending = record;
      record.timer = scheduleTimer(() => {
        if (pending !== record) return;
        record.timer = null;
        if (!isPending()) { clear(); return; }
        if (!options.canRun()) return;
        pending = null;
        void options.retry();
      }, delay);
      return true;
    }
    function wake() {
      if (!isPending()) { clear(); return false; }
      if (pending.timer == null) return schedule(Math.max(0, pending.at - now()));
      return true;
    }
    return { schedule, wake, clear, isPending };
  }


  // The same-tab bounded recovery trace; storage access is guarded and every
  // write is best-effort, so a diagnostic can never be the reason a recovery fails.
  function createMobileRecoveryTrace(options = {}) {
    const win = options.window || (typeof window !== 'undefined' ? window : globalThis);
    let trace = null;
    // The instance label is NULLABLE and comes from ONE source: an authenticated WS `hello` that already
    // passed the private-runtime instance guard. Reachability/health is not identity, so nothing else —
    // and no caller-supplied field — can put an instance into a record.
    let verifiedInstanceId = null;
    function store() {
      if (trace) return trace;
      const api = win.CTMAuthRecoveryTrace;
      if (!api || typeof api.createRecoveryTrace !== 'function') return null;
      let storage = null;
      try { storage = win.sessionStorage || null; } catch { storage = null; }
      trace = api.createRecoveryTrace({ storage });
      return trace;
    }
    return {
      read: () => store(),
      // Called at the verified hello: it persists the label for every later record, including failures.
      noteAuthenticatedInstance(instanceId, source) {
        const value = typeof instanceId === 'string' ? instanceId.trim() : '';
        if (!value) return null;
        verifiedInstanceId = value;
        return this.record('identity', { status: 200, authenticated: true, source: source || '' });
      },
      record(event, fields = {}) {
        try {
          store()?.record({
            event,
            phase: 'dashboard',
            assetVersion: options.assetVersion || '',
            ...fields,
            lastKnownInstanceId: verifiedInstanceId,
          });
        } catch { /* expected: the recovery trace is a best-effort local diagnostic, so its own failure may never break a recovery or a sign-out */ }
        return null;
      },
    };
  }

  // The phone's lease fence, exactly two conditions — the captured pointer must still be the
  // current lease AND, when one exists, its runtime must still be current. A retired runtime holding the
  // same object can therefore never apply a verdict; a capture made before any lease existed is only
  // valid while there is still none.
  function isMobileLeaseCurrent(captured, currentLease, leaseRuntimeCurrent) {
    if (captured?.lease !== currentLease) return false;
    return !currentLease || leaseRuntimeCurrent === true;
  }

  // The ONE phone/desktop recovery adapter — classification, the single-flight raw
  // identity verification, and a verdict reported through the caller's action map. Dependency
  // injected, so the app keeps its own rendering/chip/coordinator and gains no second classifier,
  // identity read or retry loop.
  function createMobileAuthRecoveryAdapter(options = {}) {
    const win = options.window || (typeof window !== 'undefined' ? window : globalThis);
    const actions = options.actions || {};
    const getPolicy = options.getPolicy || (() => win.CTMAuthRecoveryPolicy || null);
    const verify = options.verify || (() => Promise.resolve(null));
    const record = typeof options.record === 'function' ? options.record : () => {};
    const getLease = options.getLease || (() => null);
    const isLeaseCurrent = options.isLeaseCurrent || (() => true);
    let inflight = null;

    function code(err) {
      const payload = err?.payload;
      const raw = payload?.auth_error || payload?.authError || payload?.error || payload?.code
        || err?.code || err?.message || '';
      return String(raw || '').trim().replace(/-/g, '_');
    }

    function signalVerdict(err) {
      const policy = getPolicy();
      if (!policy?.classifyAuthSignal) return null;
      return policy.classifyAuthSignal({ status: Number(err?.status) || 0, code: code(err) });
    }

    function identityVerdict(status, payload) {
      const policy = getPolicy();
      if (!policy?.classifyIdentityResponse) return null;
      return policy.classifyIdentityResponse({ status: Number(status) || 0, payload });
    }

    function isAuthClose(event) {
      return signalVerdict({ status: 0, code: '' })
        ? getPolicy().classifyAuthSignal({ socketCode: Number(event?.code) || 0 })?.kind === 'verify'
        : false;
    }

    function closeCode(event) {
      if (!isAuthClose(event)) return '';
      return getPolicy().normalizeAuthCode(String(event?.reason || ''));
    }

    // Narrow on purpose: the outbox reads this as "did the server acknowledge this command?", so
    // widening it to every 5xx would replay mutations.
    function shouldRetry(err) {
      return TRANSIENT_AUTH_RETRY_CODES.has(code(err))
        && identityVerdict(503, { auth_error: code(err) })?.kind === 'retry';
    }

    function shouldHoldMissing(err) {
      return Number(err?.status) === 401 && identityVerdict(401, err?.payload)?.kind === 'missing';
    }

    // Availability is decided FIRST — a retry verdict is never a sign-out, whichever
    // principal it concerns (an owner-session 503 must reconnect, not route to sign-in). Only a
    // definitive refusal reaches the principal-specific routing, and an owner principal stays
    // owner-routed even when the code carries no `owner_` prefix (e.g. a bare `signed_out`).
    function applyVerdict(verdict = {}, result = {}) {
      const kind = verdict.kind || 'retry';
      const value = verdict.code || '';
      if (kind === 'authenticated') { actions.authenticated?.(value, result); return; }
      if (kind === 'denied') { actions.denied?.(value, result); return; }
      if (kind === 'retry') { actions.retry?.(value, result); return; }
      if (isOwnerRouted(result, value)) { actions.ownerRequired?.(value, result); return; }
      if (kind === 'missing') { actions.missing?.(value, result); return; }
      actions.refused?.(value, result);
    }

    function isOwnerRouted(result, value) {
      if (result?.auth?.source === OWNER_SOURCE) return true;
      if (/^owner_/u.test(value) || value === 'signed_out') return true;
      return typeof options.isOwnerPrincipal === 'function' && options.isOwnerPrincipal() === true;
    }

    // ONE single-flight read per failure, applied only while its lease is still current.
    // The captured lease is ALWAYS compared (null included) and the owner's result fence is consulted,
    // so a read that resolves after the identity/fence moved never retires its replacement.
    function isResultCurrent(result) {
      if (!result || result.stale) return false;
      const check = options.isResultCurrent;
      return typeof check === 'function' ? check(result) === true : true;
    }

    function verifyOnce(reason = {}) {
      if (inflight) return inflight;
      const captured = getLease();
      const run = Promise.resolve()
        .then(() => verify(reason))
        .then((result) => {
          if (!isResultCurrent(result)) return null;
          const verdict = { ...(result.verdict || {}) };
          record('identity', {
            status: Number(result.status) || 0,
            code: verdict.code || '',
            authenticated: result.auth?.authenticated === true,
            source: result.auth?.source || '',
          });
          if (isLeaseCurrent(captured)) applyVerdict(verdict, result);
          return result;
        })
        // Availability, never identity — and only while the captured lease is still the current one, so
        // an exception from an older identity can never drive retry for the principal that replaced it.
        .catch(() => { if (isLeaseCurrent(captured)) actions.retry?.('', null); return null; });
      const tracked = run.then((value) => {
        if (inflight === tracked) inflight = null;
        return value;
      });
      inflight = tracked;
      return tracked;
    }

    return {
      getPolicy,
      code,
      signalVerdict,
      identityVerdict,
      isAuthClose,
      closeCode,
      shouldRetry,
      shouldHoldMissing,
      verifyOnce,
      isResultCurrent,
    };
  }

  function createMobilePrincipalAccess(options = {}) {
    const win = options.window || (typeof window !== 'undefined' ? window : globalThis);
    const location = options.location || win.location || { origin: 'http://localhost' };
    const rawFetch = options.fetch || win.fetch.bind(win);
    const access = options.access || win.DesktopOwnerAccess;
    const authPolicy = options.authPolicy || win.CTMAuthRecoveryPolicy || null;
    let onAuthRequired = options.onAuthRequired || function() {};
    let onRetryableFailure = options.onRetryableFailure || function() {};
    let onPreparationFailure = options.onPreparationFailure || function() {};
    let preparing = null;
    let observedIdentity = null;
    let ticketPrepared = false;
    let lastMode = 'unknown';
    let initialResult = null;
    // This raw auth/me read rides the phone's ONE conditional identity fetch (private-api.js)
    // when the app hands over its identity cache. With no cache — the desktop, or a bare instance in
    // a unit test — it stays exactly one unconditional GET, as before.
    let getIdentityCache = typeof options.getIdentityCache === 'function'
      ? options.getIdentityCache
      : (options.identityCache && typeof options.identityCache === 'object' ? () => options.identityCache : null);
    let wrappedIdentityFetch = null;
    let wrappedIdentityCache = null;

    function identityFetch() {
      const cache = getIdentityCache ? getIdentityCache() : null;
      if (!cache || typeof cache.peek !== 'function') return rawFetch;
      const wrap = options.createConditionalFetch || win.CTMMobilePrivateApi?.createConditionalIdentityFetch;
      if (typeof wrap !== 'function') return rawFetch;
      if (!wrappedIdentityFetch || wrappedIdentityCache !== cache) {
        wrappedIdentityFetch = wrap(rawFetch, cache);
        wrappedIdentityCache = cache;
      }
      return wrappedIdentityFetch;
    }

    if (access && typeof access.configure === 'function') {
      access.configure({
        window: win,
        location,
        document: options.document || win.document,
        fetch: rawFetch,
        onAuthRequired,
        onRetryableFailure,
      });
    }

    function identitySignature(auth = {}) {
      const owner = auth.source === OWNER_SOURCE;
      return [auth.authenticated === true ? '1' : '0', String(auth.source || ''),
        String(owner ? auth.ownerSessionId || '' : ''), String(owner ? auth.ownerGeneration ?? '' : ''),
        String(owner ? '' : auth.deviceId || '')].join('|');
    }

    async function readIdentity() {
      const response = await identityFetch()('/api/auth/me', {
        method: 'GET', credentials: 'same-origin', cache: 'no-store',
      });
      let payload = null;
      try { payload = await response.json(); } catch { payload = null; }
      if (!response?.ok) {
        const error = new Error(String(payload?.message || payload?.error || `HTTP ${response?.status || 0}`));
        error.status = Number(response?.status) || 0;
        error.code = String(payload?.auth_error || payload?.code || payload?.error || 'owner_auth_unavailable');
        error.payload = payload;
        throw error;
      }
      return payload || {};
    }

    function prepare() {
      if (initialResult) return Promise.resolve(initialResult);
      if (preparing) return preparing;
      // No shared vocabulary, no protected preparation — never a silent fallback to an
      // older classifier (only an owner that declares the surface is held to it).
      if (typeof access?.hasAuthRecoveryPolicy === 'function' && !authPolicy && access.hasAuthRecoveryPolicy() !== true) {
        return Promise.reject(Object.assign(
          new Error('Auth recovery policy is unavailable'),
          { status: 503, code: 'auth_policy_unavailable' },
        ));
      }
      const pending = (async () => {
        const identity = await readIdentity();
        const auth = identity.auth || {};
        if (auth.authenticated === true && auth.source === OWNER_SOURCE) {
          if (!access || typeof access.prepareDesktopAccess !== 'function') {
            throw Object.assign(new Error('Owner access bootstrap is unavailable'), { status: 503, code: 'owner_auth_unavailable' });
          }
          const result = await access.prepareDesktopAccess();
          lastMode = result?.mode || access.getPrincipalKind?.() || 'owner';
          ticketPrepared = lastMode === 'owner';
          observedIdentity = identitySignature(auth);
          const prepared = { mode: lastMode, auth };
          initialResult = prepared;
          return prepared;
        }
        lastMode = auth.authenticated === true && auth.source === 'device-token' ? 'device' : 'legacy';
        ticketPrepared = false;
        observedIdentity = identitySignature(auth);
        return { mode: lastMode, auth };
      })();
      preparing = pending.then((result) => { initialResult = result; return result; })
        .catch((error) => {
          onPreparationFailure(error);
          throw error;
        })
        .finally(() => { if (preparing === wrapped) preparing = null; });
      const wrapped = preparing;
      return wrapped;
    }

    async function prepareSocket() {
      const prepared = await prepare();
      const auth = prepared?.auth || {};
      if (auth.authenticated === true && auth.source === OWNER_SOURCE
          && (prepared.mode !== 'owner' || !access?.isOwnerActive?.())) {
        throw Object.assign(new Error('Owner access bootstrap is unavailable'), { status: 503, code: 'owner_auth_unavailable' });
      }
      const socketMode = prepared.mode === 'owner' ? 'owner'
        : prepared.mode === 'device' || (auth.authenticated === true && !auth.isLoopback) ? 'ticket'
          : prepared.mode === 'legacy' && auth.authenticated === true && auth.source === 'loopback' && auth.isLoopback === true ? 'legacy' : 'none';
      return { ...prepared, socketMode };
    }

    async function observeIdentity(auth = {}) {
      const signature = identitySignature(auth);
      if (signature === observedIdentity) {
        initialResult = { mode: lastMode, auth };
        return initialResult;
      }
      if (auth.authenticated === true && (auth.source === OWNER_SOURCE || lastMode === 'owner')) {
        if (!access || typeof access.prepareDesktopAccess !== 'function') {
          throw Object.assign(new Error('Owner access bootstrap is unavailable'), { status: 503, code: 'owner_auth_unavailable' });
        }
        ticketPrepared = false;
        const result = await access.prepareDesktopAccess();
        lastMode = result?.mode || access.getPrincipalKind?.() || 'legacy';
        ticketPrepared = lastMode === 'owner';
        observedIdentity = signature;
        initialResult = { mode: lastMode, auth };
        return initialResult;
      }
      lastMode = auth.authenticated === true && auth.source === 'device-token' ? 'device' : 'legacy';
      ticketPrepared = false;
      if (lastMode === 'legacy' && access?.getPrincipalKind?.() === 'owner') {
        ticketPrepared = false;
        const result = await access.prepareDesktopAccess();
        lastMode = result?.mode || access.getPrincipalKind?.() || 'legacy';
        ticketPrepared = lastMode === 'owner';
      }
      observedIdentity = signature;
      initialResult = { mode: lastMode, auth };
      return initialResult;
    }

    async function prepareReconnect() {
      if (lastMode !== 'owner') return { mode: lastMode };
      const result = await access.prepareReconnect();
      ticketPrepared = result?.mode === 'owner';
      return result;
    }

    async function openWebSocket(options = {}) {
      if (lastMode === 'owner') {
        if (!ticketPrepared) await prepareReconnect();
        ticketPrepared = false;
        return access.openWebSocket(options);
      }
      return null;
    }

    return {
      createPreparationRetry,
      configure(next = {}) {
        if (typeof next.onAuthRequired === 'function') onAuthRequired = next.onAuthRequired;
        if (typeof next.onRetryableFailure === 'function') onRetryableFailure = next.onRetryableFailure;
        if (typeof next.onPreparationFailure === 'function') onPreparationFailure = next.onPreparationFailure;
        if (typeof next.getIdentityCache === 'function') getIdentityCache = next.getIdentityCache;
        else if (next.identityCache && typeof next.identityCache === 'object') getIdentityCache = () => next.identityCache;
        access?.configure?.({ window: win, location, document: options.document || win.document, fetch: rawFetch, onAuthRequired, onRetryableFailure });
      },
      prepare,
      prepareSocket,
      observeIdentity,
      prepareReconnect,
      openWebSocket,
      // The raw verifier lives with the access owner — one implementation, one fetch policy.
      verifyIdentity: (options = {}) => {
        if (typeof access?.verifyIdentity !== 'function') {
          return Promise.resolve({ stale: true, status: 0, payload: null, auth: null, verdict: { kind: 'retry', code: 'auth_policy_unavailable' } });
        }
        return access.verifyIdentity(options);
      },
      // The owner's own fence for a result the app applies later (never the stale boolean alone).
      isIdentityCurrent: (result) => (typeof access?.isIdentityCurrent === 'function'
        ? access.isIdentityCurrent(result) === true
        : result?.stale !== true),
      hasAuthRecoveryPolicy: () => !!authPolicy || access?.hasAuthRecoveryPolicy?.() === true,
      handleAuthFailure: (error) => access?.handleAuthFailure?.(error) || { retry: false, terminal: false },
      isOwnerActive: () => lastMode === 'owner' && !!access?.isOwnerActive?.(),
      isMutationBlocked: () => lastMode === 'owner' && !!access?.isMutationBlocked?.(),
      getPrincipalKind: () => lastMode,
      getAccess: () => access,
      getRawFetch: () => rawFetch,
    };
  }

  return {
    createMobilePrincipalAccess,
    createPreparationRetry,
    createMobileAuthRecoveryAdapter,
    createMobileRecoveryTrace,
    isMobileLeaseCurrent,
    TRANSIENT_AUTH_RETRY_CODES,
  };
});
