'use strict';

(function exposeMobilePrivateApi(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMMobilePrivateApi = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  // The bounded LOCAL refusal of a conditional model action whose reviewed snapshot is no longer
  // usable. It is never a privacy pause, never an auth failure and never a fabricated server status, so
  // it must not invalidate the (still current) private lease or run the mobile auth-error path.
  const MODEL_ACTION_SNAPSHOT_STALE_CODE = 'model_action_snapshot_stale';

  // The two identity
  // reads are conditional (ETag/304) and single-flight per path.
  const CONDITIONAL_PATHS = Object.freeze(['/api/auth/me', '/api/instance/manifest', '/api/auth/identity']);

  // The phone transcript page is conditional too, but its validator belongs to the WINDOW the caller asked
  // for, not to an identity — so it must never ride the identity cache (that one keys by pathname and
  // rehydrates a REMEMBERED body on a 304, which for `/api/session/messages` would be a different
  // session's page). A caller marks such a read `transcriptConditional: true` and passes its own
  // `etag`; the transport puts it on the wire BY HAND, keeps `cache: 'no-store'` (the default), and
  // answers `{notModified, etag, page}` so the caller can tell "keep the rows" (304) from "apply
  // these rows" (200) — the ETag of a 200 is otherwise invisible to a caller.
  const TRANSCRIPT_CONDITIONAL_PATHS = Object.freeze(['/api/session/messages']);

  function copyJson(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  }

  // The phone's ONE identity memory — `{ etag, body }` per path, `peek` handing back a fresh
  // deep copy so no reader can mutate the remembered bytes. It outlives any api instance on purpose:
  // the app builds the private-state runtime BEFORE the api exists, and all three identity readers
  // (the transport, principal-access and the private-state scope) share this one map.
  function createIdentityCache() {
    const byPath = new Map();
    let generation = 0;
    return {
      peek(path) {
        const record = byPath.get(String(path));
        return record ? { etag: record.etag, body: copyJson(record.body) } : null;
      },
      peekEtag: (path) => byPath.get(String(path))?.etag ?? null,
      remember(path, etag, body) {
        if (etag) byPath.set(String(path), { etag: String(etag), body: copyJson(body) });
      },
      // A clear() ends the identity that owned these bytes, so it also ends every coalescing window
      // built on them (`generation` is part of a wrapper's record key): the next read is a fresh one.
      clear() { byPath.clear(); generation += 1; },
      generation: () => generation,
    };
  }

  // ONE wrapper around a fetch implementation, so every identity reader stops hand-rolling the
  // same logic. It is a fetch-compatible `(path, init) => Promise<responseLike>`: for a GET on a
  // conditional path it single-flights per path (a second caller while one is IN FLIGHT shares the
  // same underlying request; a settled read is never reused — a fresh sign-in or an owner replacement
  // must be visible to the very next read, and the ETag makes that re-read a bodiless 304), sends
  // If-None-Match from the cache, answers a 304 from the remembered bytes, and remembers a 200's tag + body. Every
  // sharer gets its OWN response-like object (a real Response body can be consumed once), built from
  // the single physical read. A non-conditional path/method is the untouched real Response.
  function createConditionalIdentityFetch(fetchImpl, identityCache, options = {}) {
    const cache = identityCache && typeof identityCache.peek === 'function' ? identityCache : createIdentityCache();
    // ONE coalescing domain per WRAPPER, not one per cache: single-flight is the caller's own promise
    // discipline ("this caller does not issue the same read twice"), and the cache — not a shared
    // in-flight registry — is what makes a read several callers may all reuse. A shared registry would
    // let a NEWER preparation adopt an OLDER operation's parked read, which the phone tests pin as
    // forbidden (a retired scope must never answer for a newer one).
    const inFlight = new Map();
    const coalesceKey = typeof options.getCoalesceKey === 'function' ? options.getCoalesceKey : null;

    function responseLike(status, headers, body, text = undefined) {
      const payload = body === undefined ? null : body;
      const raw = text === undefined ? JSON.stringify(payload) : text;
      const shared = {
        ok: status >= 200 && status < 300,
        status,
        headers: headers || { get: () => null },
        json: async () => copyJson(payload),
        text: async () => raw,
        clone: () => responseLike(status, headers, payload, raw),
      };
      // Read-only marker (never enumerable, so the object still compares equal to a plain response
      // shape): a response-like this wrapper built is already multi-consumable — every json()/text()
      // call returns a fresh copy — so every sharer may simply share it.
      Object.defineProperty(shared, 'ctmIdentityShared', { value: true });
      return shared;
    }

    // ONE physical read may have several callers waiting on it (the transport, principal-access and
    // the private-state scope all revalidate the same identity). A response-like the wrapper built is
    // shared as-is; a RAW transport response can only be consumed once, so every caller is handed its
    // OWN clone — never the same body twice, and never a body this wrapper had no reason to read.
    function handout(response) {
      if (!response || response.ctmIdentityShared === true) return response;
      if (typeof response.clone !== 'function') return response;
      try { return response.clone(); } catch { return response; }
    }

    async function read(path, pathname, init, retried = false) {
      const remembered = cache.peek(pathname);
      const headers = { ...(init?.headers || {}) };
      if (remembered?.etag) headers['If-None-Match'] = remembered.etag;
      const response = await fetchImpl(path, { ...init, headers });
      if (response?.status === 304) {
        if (remembered?.body !== undefined) return responseLike(200, response.headers, remembered.body);
        // A tag whose bytes we no longer hold cannot happen when the tag came from peek(); if a caller
        // supplied one, re-read UNCONDITIONALLY — once — rather than invent a body.
        if (retried) return response;
        const retryHeaders = { ...(init?.headers || {}) };
        for (const key of Object.keys(retryHeaders)) {
          if (key.toLowerCase() === 'if-none-match') delete retryHeaders[key];
        }
        return read(path, pathname, { ...init, headers: retryHeaders }, true);
      }
      // The wrapper only ever consumes a response it is going to REMEMBER: a 200 carrying an ETag.
      // Every other status (401/403/410/…) is handed back untouched and unread, so a response the
      // caller's own fence retires is still discarded before anything parses or publishes it.
      const etag = response?.headers?.get?.('etag') || null;
      if (response?.status !== 200 || !etag) return response;
      let text = null;
      let body;
      try {
        const probe = typeof response.clone === 'function' ? response.clone() : response;
        text = await probe.text();
        body = JSON.parse(text);
      } catch { body = undefined; }
      if (typeof body === 'undefined') return response;
      cache.remember(pathname, etag, body);
      // A 200 is handed on as the REAL response (its body is still unread — the parse above ran on a
      // clone): callers that reached the server see exactly the object they always saw. Only a 304
      // needs a response-like, because the wire carried no body for it.
      return response;
    }

    return function conditionalIdentityFetch(path, init = {}) {
      let pathname = null;
      try { pathname = new URL(String(path), 'http://identity.invalid').pathname; } catch { pathname = null; }
      const method = String(init?.method || 'GET').toUpperCase();
      if (method !== 'GET' || !pathname || !CONDITIONAL_PATHS.includes(pathname)) return fetchImpl(path, init);
      // The record belongs to ONE cache generation and, while it is in flight, to ONE preparation
      // operation, compared by IDENTITY (an operation is a fresh object, never a string). A newer
      // operation must never be made to await the older one's parked read: the stale-read fence in
      // performRequest() can only reject it once its response arrives. Only an IN-FLIGHT read is
      // shared: a settled one is never handed to a later caller, however recent, because an identity
      // change (a fresh sign-in, an owner replacement) must be visible to the next read — which the ETag turns
      // into a bodiless 304 anyway.
      const generation = cache.generation?.() ?? 0;
      const operation = coalesceKey ? (coalesceKey() ?? null) : null;
      const shared = inFlight.get(pathname);
      if (shared && shared.pending && shared.generation === generation && shared.operation === operation) {
        return shared.promise.then(handout);
      }
      const record = { generation, operation, pending: true, promise: null };
      record.promise = read(path, pathname, init).then((response) => {
        record.pending = false;
        return response;
      }, (error) => { record.pending = false; throw error; });
      inFlight.set(pathname, record);
      return record.promise.then(handout);
    };
  }

  function modelActionSnapshotStaleError() {
    return Object.assign(new Error('Model options changed; review and apply again.'), { code: MODEL_ACTION_SNAPSHOT_STALE_CODE });
  }

  // The phone's DEFAULT read deadline. Over a relay at RTT 0.3–4.6 s a read with no
  // caller-supplied `timeoutMs` used to have no abort at all, so a request stalled on a dead relay path
  // never rejected and the phone spun forever. A GET/HEAD (absent method = GET) that names no `timeoutMs`
  // key now gets clamp(3·rto + 10000, 30000, 60000), where `rto` comes from the injected `getLinkRtoMs`
  // (the phone's WS liveness estimator). A null/absent/throwing reader is 30000 — the phone can still say
  // "slow" even when it cannot measure. An explicit `timeoutMs: 0` (the long-poll opt-out) keeps today's
  // no-deadline behaviour, and every non-GET/HEAD request is unchanged.
  const READ_TIMEOUT_RTO_FACTOR = 3;
  const READ_TIMEOUT_RTO_BASE_MS = 10000;
  // The floor is 30 s, not lower: a hub read may fan out to a slow box under the hub's own
  // linkBudgetMs ceilings (30 s), so the phone must not abort before the hub answers with a partial.
  const READ_TIMEOUT_FLOOR_MS = 30000;
  const READ_TIMEOUT_CEIL_MS = 60000;
  const READ_TIMEOUT_DEFAULT_MS = 30000;

  function defaultReadTimeoutMs(getLinkRtoMs, method) {
    if (method !== 'GET' && method !== 'HEAD') return 0;
    let rtoMs = null;
    try { rtoMs = typeof getLinkRtoMs === 'function' ? getLinkRtoMs() : null; }
    catch { rtoMs = null; /* expected: a liveness reader that throws leaves the default deadline, never the read's */ }
    if (typeof rtoMs !== 'number' || !Number.isFinite(rtoMs)) return READ_TIMEOUT_DEFAULT_MS;
    const derived = READ_TIMEOUT_RTO_FACTOR * rtoMs + READ_TIMEOUT_RTO_BASE_MS;
    return Math.min(READ_TIMEOUT_CEIL_MS, Math.max(READ_TIMEOUT_FLOOR_MS, Math.round(derived)));
  }

  function createMobilePrivateApi(dependencies = {}) {
    const identityCache = dependencies.identityCache && typeof dependencies.identityCache.peek === 'function'
      ? dependencies.identityCache : createIdentityCache();
    // One wrapper per api instance, over a stable indirection (getRawPrincipalFetch() returns a fresh
    // function each call, so it cannot be wrapped once directly).
    const conditionalIdentityFetch = createConditionalIdentityFetch(
      (path, init) => (dependencies.getRawPrincipalFetch?.() || dependencies.getFetch())(path, init),
      identityCache,
      { getCoalesceKey: () => (typeof dependencies.getPreparationOperation === 'function' ? dependencies.getPreparationOperation() : null) },
    );

    // A data response that proves the
    // identity is no longer trustworthy — 401, 403, or an /api/auth/me // /api/instance/manifest
    // mismatch — must clear the settled-ok verify reuse window, so the very next verifyCurrent reads the
    // identity for real instead of reusing a stale OK. Best-effort: a failure here can never change the
    // response the caller is about to see.
    function invalidateVerifyReuse(reason) {
      try { dependencies.invalidateVerifyReuse?.(reason); }
      catch { /* expected: clearing the verify reuse window is advisory; its failure cannot alter this response */ }
    }

    // An identity verify that did not
    // answer while its lease is STILL current is a transient operation failure, never
    // `private_scope_changed`. The phone injects the one factory
    // (public/m/transcript-retry.js); this fallback keeps the contract for a bare api instance
    // (a unit test, or any non-phone caller) that never passes one.
    const privateVerifyUnavailableError = typeof dependencies.privateVerifyUnavailableError === 'function'
      ? dependencies.privateVerifyUnavailableError
      : () => Object.assign(new Error('Checking this phone with CTM…'), { code: 'private_verify_unavailable', status: 0, transientAuth: true, retryable: true });

    // A non-conditional path goes straight through, so every existing caller keeps its exact
    // behaviour — including a synchronous URL error surfacing as a rejected promise, exactly as it
    // did when request() was itself async.
    function request(path, options = {}) {
      try {
        return dispatch(path, options);
      } catch (error) {
        return Promise.reject(error);
      }
    }

    function dispatch(path, options) {
      const win = dependencies.window || window;
      const method = String(options.method || 'GET').toUpperCase();
      const requestUrl = new URL(path, win.location.origin);
      return performRequest(path, options, requestUrl, method);
    }

    async function performRequest(path, options, requestUrl, method) {
      // `options.authScope === 'action'` marks a request whose server-side failure belongs
      // to the CARD that asked for it, never to the page. It changes exactly two things: the
      // like-for-like refusal tail below (no `invalidateVerifyReuse`, no `handleMobileAuthError` — the
      // caller's own `noteActionAuthRefusal` instead), and the abort mapping in the outer catch.
      const actionScope = options.authScope === 'action';
      const conditionalPath = method === 'GET' && CONDITIONAL_PATHS.includes(requestUrl.pathname);
      const transcriptConditional = method === 'GET' && options.transcriptConditional === true
        && TRANSCRIPT_CONDITIONAL_PATHS.includes(requestUrl.pathname);
      const transcriptEtag = transcriptConditional && options.etag ? String(options.etag) : '';
      const rawBootstrapRead = conditionalPath;
      const bootstrapRead = rawBootstrapRead || method === 'GET' && requestUrl.pathname === '/api/settings' && requestUrl.searchParams.get('key') === 'ui_theme_mode';
      // The conditional paths read through the shared wrapper (ETag/304 + single-flight + the one
      // identity cache); every other read is the raw principal fetch, unchanged.
      const requestFetch = rawBootstrapRead ? conditionalIdentityFetch : dependencies.getFetch();
      const lease = bootstrapRead ? (dependencies.isReady() ? dependencies.getLease() : null) : dependencies.getLease();
      const runtime = dependencies.getRuntime();
      const preparationFenceEnabled = rawBootstrapRead && lease === null && typeof dependencies.getPreparationOperation === 'function';
      const preparationOperation = preparationFenceEnabled ? dependencies.getPreparationOperation() : undefined;
      const assertPreparationCurrent = () => {
        if (preparationFenceEnabled && dependencies.getPreparationOperation() !== preparationOperation) {
          throw dependencies.privateScopeChangedError();
        }
      };
      const assertNotAborted = (controller, signal) => {
        if (controller?.signal.aborted) throw controller.signal.reason;
        if (signal?.aborted) throw signal.reason;
      };
      if (!bootstrapRead) {
        if (!dependencies.isReady() || !dependencies.privateLeaseCurrent(lease)) throw dependencies.privateScopeChangedError();
        let verified;
        try { verified = await runtime.verifyCurrent(lease); }
        catch (err) {
          if (!dependencies.privateLeaseCurrent(lease)) throw dependencies.privateScopeChangedError();
          throw err;
        }
        if (verified !== true) {
          if (dependencies.privateLeaseCurrent(lease)) throw privateVerifyUnavailableError(); // The check did not answer, the identity did not change — fail the OPERATION, keep the lease
          dependencies.invalidate(lease);
          throw dependencies.privateScopeChangedError();                                                    // A lease that is really gone
        }
      }

      // An EXPLICIT `timeoutMs` key wins (including `0`, the long-poll opt-out); a GET/HEAD
      // that names no key gets the default read deadline above; anything else is unchanged.
      const hasExplicitTimeout = Object.prototype.hasOwnProperty.call(options, 'timeoutMs');
      const timeoutMs = hasExplicitTimeout
        ? Math.max(0, Number(options.timeoutMs) || 0)
        : defaultReadTimeoutMs(dependencies.getLinkRtoMs, method);
      const externalSignal = options.signal;
      // The optional conditional-Apply predicate. Its PRESENCE — never its value — is what counts: an
      // absent property preserves every existing caller, while a SUPPLIED `undefined`, `null`, string,
      // `false`, non-function, throw, promise or non-literal-true answer fails closed. It is captured
      // here, REMOVED from the raw RequestInit below, and evaluated synchronously immediately before the
      // physical fetch.
      const hasPreSendGuard = Object.prototype.hasOwnProperty.call(options, 'beforeSend');
      const preSendGuard = hasPreSendGuard ? options.beforeSend : undefined;
      const controller = timeoutMs > 0 || lease ? new AbortController() : null;
      if (lease && controller) dependencies.privateRequestControllers.add(controller);
      let timeout = null;
      let abortListener = null;
      try {
        assertPreparationCurrent();
        if (controller && externalSignal) {
          abortListener = () => controller.abort(externalSignal.reason);
          if (externalSignal.aborted) abortListener();
          else externalSignal.addEventListener('abort', abortListener, { once: true });
        }
        if (controller && timeoutMs > 0) timeout = setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs);
        const fetchOptions = { ...options };
        delete fetchOptions.timeoutMs;
        delete fetchOptions.beforeSend;
        delete fetchOptions.transcriptConditional;
        delete fetchOptions.etag;
        // Serialized RequestInit FIRST (no callback field ever reaches the transport) …
        const requestInit = {
          credentials: 'same-origin',
          cache: options.cache || 'no-store',
          headers: { 'content-type': 'application/json', ...(transcriptEtag ? { 'If-None-Match': transcriptEtag } : {}), ...(options.headers || {}) },
          ...fetchOptions,
          signal: controller?.signal || externalSignal,
          body: options.body && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body,
        };
        assertPreparationCurrent();
        // The abort reason already recorded on the controller (or the caller's own signal) keeps
        // PRIORITY over the new refusal: the existing helper, its exact reason semantics and the
        // cleanup below are unchanged.
        assertNotAborted(controller, externalSignal);
        // … then the last synchronous gate, immediately before the fetch: a supplied non-function, a
        // throw and any non-literal-true answer all fail closed, with no await in between.
        if (hasPreSendGuard) {
          let allowed = false;
          try { allowed = typeof preSendGuard === 'function' && preSendGuard() === true; } catch (_) { allowed = false; }
          if (!allowed) throw modelActionSnapshotStaleError();
        }
        let res;
        try {
          res = await requestFetch(path, requestInit);
        } catch (err) {
          if (lease && !dependencies.privateLeaseCurrent(lease)) throw dependencies.privateScopeChangedError();
          assertPreparationCurrent();
          assertNotAborted(controller, externalSignal);
          throw err;
        }
        assertPreparationCurrent();
        if (lease && !dependencies.privateLeaseCurrent(lease)) throw dependencies.privateScopeChangedError();
        assertNotAborted(controller, externalSignal);
        // A 304 already arrived as a 200-shaped answer (the wrapper rehydrates the remembered
        // bytes), so it flows through every post-read check below exactly as a 200 does.
        let json = null;
        try { json = await res.json(); } catch (err) {
          if (lease && !dependencies.privateLeaseCurrent(lease)) throw dependencies.privateScopeChangedError();
          assertPreparationCurrent();
          assertNotAborted(controller, externalSignal);
        }
        assertPreparationCurrent();
        if (lease) {
          if (!dependencies.privateLeaseCurrent(lease)) {
            dependencies.invalidate(lease);
            throw dependencies.privateScopeChangedError();
          }
          let verified;
          try { verified = await runtime.verifyCurrent(lease); }
          catch (err) {
            if (!dependencies.privateLeaseCurrent(lease)) throw dependencies.privateScopeChangedError();
            assertNotAborted(controller, externalSignal);
            throw err;
          }
          if (verified !== true) {
            if (dependencies.privateLeaseCurrent(lease)) throw privateVerifyUnavailableError();
            dependencies.invalidate(lease);
            throw dependencies.privateScopeChangedError();
          }
        }
        assertNotAborted(controller, externalSignal);
        // The transcript's own 304 is not an error — it is the answer "the rows you hold are the
        // rows this window has". It carries no body, so nothing is parsed; the caller keeps its DOM.
        if (transcriptConditional && res.status === 304) {
          return { notModified: true, etag: res.headers?.get?.('etag') || transcriptEtag || null, page: null };
        }
        if (!res.ok) {
          const err = new Error(dependencies.responseErrorMessage(json, `HTTP ${res.status}`));
          err.status = res.status;
          err.payload = json;
          err.retryAfterMs = dependencies.parseRetryAfterMs(res.headers?.get?.('Retry-After'));
          if (actionScope) err.authScope = 'action';
          if (!actionScope && (err.status === 401 || err.status === 403)) invalidateVerifyReuse(err.status === 403 ? 'auth_403' : 'auth_401');
          if (err.code === 'private_scope_changed') throw err;
          assertPreparationCurrent();
          if (lease && !dependencies.privateLeaseCurrent(lease)) throw dependencies.privateScopeChangedError();
          // An action's refusal is judged by its own card (never the page-level recovery), so
          // the caller's `noteActionAuthRefusal` owns the 401/403 — and the transport returns the
          // failure to its caller exactly as before.
          if (actionScope) {
            if ((err.status === 401 || err.status === 403) && typeof dependencies.noteActionAuthRefusal === 'function') dependencies.noteActionAuthRefusal(err, lease);
            throw err;
          }
          dependencies.handleMobileAuthError(err, lease);
          throw err;
        }
        if (lease && requestUrl.pathname === '/api/auth/me' && !runtime.matchesAuth(json?.auth, lease)) {
          invalidateVerifyReuse('identity_mismatch');
          dependencies.invalidate(lease);
          throw dependencies.privateScopeChangedError();
        }
        if (lease && requestUrl.pathname === '/api/instance/manifest'
          && !runtime.matchesInstance(json?.identity?.instanceId, lease)) {
          invalidateVerifyReuse('identity_mismatch');
          dependencies.invalidate(lease);
          throw dependencies.privateScopeChangedError();
        }
        assertPreparationCurrent();
        if (lease && !dependencies.privateLeaseCurrent(lease)) throw dependencies.privateScopeChangedError();
        // A transcript read always answers in the caller's conditional shape (the 200's own ETag
        // is what the next request revalidates with); every other read is the parsed JSON, unchanged.
        return transcriptConditional
          ? { notModified: false, etag: res.headers?.get?.('etag') || null, page: json }
          : json;
      } catch (err) {
        // A deadline is an abort signal, and an action must be able to tell its
        // own TIMEOUT from a user abort — so the two DOMException names become the card's own codes. A
        // DOMException's legacy `code` is getter-only, so the mapping rides a fresh error the caller
        // owns (carrying status/payload when the refusal had them) instead of mutating the DOMException.
        if (actionScope && err && typeof err === 'object') {
          const name = String(err.name || '');
          if (name === 'TimeoutError' || name === 'AbortError') {
            const mapped = new Error(String(err.message || '') || name);
            mapped.name = name;
            mapped.code = name === 'TimeoutError' ? 'action_timeout' : 'action_aborted';
            mapped.authScope = 'action';
            if (err.status !== undefined) mapped.status = err.status;
            if (err.payload !== undefined) mapped.payload = err.payload;
            throw mapped;
          }
        }
        throw err;
      } finally {
        if (timeout) clearTimeout(timeout);
        if (externalSignal && abortListener) externalSignal.removeEventListener('abort', abortListener);
        if (controller) dependencies.privateRequestControllers.delete(controller);
      }
    }
    return Object.freeze({ request, identityCache });
  }

  // The WHOLE phone conditional-model-Apply orchestration, moved here so it lives beside the
  // private transport whose last gate it arms. The app keeps a thin NAMED wrapper with its configured
  // `api`, the shared mutation runner and the scope error, so `host.request` stays bound to
  // real shipped code. The helper never resolves an owner, a model id or a UI policy of its own; it
  // only composes the captured pre-send obligation into one authorized write and maps the bounded refusals.
  async function runPhoneModelRequest(dependencies, method, path, body, operation) {
    const { api, runQueueBuilderMutation, privateScopeChangedError } = dependencies || {};
    const isCurrent = () => Boolean(operation && operation.isCurrent?.() === true);
    // The lifetime's combined pre-send obligation for the captured conditional snapshot: the ordinary
    // operation currentness AND the reviewed-snapshot predicate. It is checked immediately before EVERY
    // action attempt and forwarded unchanged to the transport's own final fetch. It is deliberately NOT
    // the queue's currentness — that queue re-checks after an awaited action, where freshness alone must
    // never turn an already dispatched success into an unsent refusal.
    const snapshotCurrent = () => typeof operation?.beforeSend !== 'function' || operation.beforeSend() === true;
    const forwarded = typeof operation?.beforeSend === 'function'
      ? { beforeSend: () => operation.beforeSend() === true } : {};
    const stale = () => ({ ok: false, status: 0, body: { code: MODEL_ACTION_SNAPSHOT_STALE_CODE } });
    const paused = () => ({ ok: false, status: 0, body: { code: 'private_state_paused' }, privatePaused: true });
    if (!isCurrent()) return paused();
    const action = () => {
      if (!isCurrent()) throw privateScopeChangedError();
      if (!snapshotCurrent()) throw modelActionSnapshotStaleError();
      return api(path, { method, body, signal: operation.signal, ...forwarded });
    };
    try {
      // Every model write (lead-model POST / cancel, delegate-prefs PUT / DELETE) is one authorized send.
      const origin = { lease: operation.lease, pane: null, sessionId: '', queue: false };
      const json = method === 'GET' ? await action() : await runQueueBuilderMutation(action, {
        origin, isOperationCurrent: isCurrent,
      });
      if (!isCurrent()) return paused();
      return { ok: true, status: 200, body: json || {} };
    } catch (err) {
      if (!isCurrent()) return paused();
      // ONLY the local bounded refusal code maps to the stale shape. A genuine HTTP failure keeps its
      // real status and payload, so a typed 409 still reaches the conditional conflict handling.
      if (err?.code === MODEL_ACTION_SNAPSHOT_STALE_CODE) return stale();
      if (!err?.status) throw err;
      return { ok: false, status: err.status, body: err.payload || { message: err.message } };
    }
  }

  // The phone transcript page's one normalization: an array, `{messages}`, `{data}` or `{items}` all become
  // the same page shape. Moved verbatim out of app.js (which is at its line ceiling) — one call site there.
  function normalizeSessionMessagesPayload(data) {
    if (Array.isArray(data)) {
      return {
        messages: data,
        hasMore: false,
        nextOffset: data.length,
        total: data.length,
        pageKind: 'messages',
        conversationBudget: null,
      };
    }
    const messages = Array.isArray(data?.messages)
      ? data.messages
      : (Array.isArray(data?.data) ? data.data : (Array.isArray(data?.items) ? data.items : []));
    return {
      messages,
      hasMore: !!(data?.has_more || data?.hasMore),
      nextOffset: Number.isFinite(Number(data?.next_offset ?? data?.nextOffset))
        ? Number(data?.next_offset ?? data?.nextOffset)
        : messages.length,
      total: Number.isFinite(Number(data?.total)) ? Number(data.total) : messages.length,
      pageKind: String(data?.page_kind || data?.pageKind || ''),
      conversationBudget: data?.conversationBudget && typeof data.conversationBudget === 'object'
        ? data.conversationBudget
        : null,
    };
  }

  return { createMobilePrivateApi, runPhoneModelRequest, createIdentityCache, createConditionalIdentityFetch, CONDITIONAL_PATHS, normalizeSessionMessagesPayload };
});
