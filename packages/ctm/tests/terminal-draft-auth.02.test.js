'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { authorize, getHttpAuthRule, getWsAuthRule } = require('../lib/auth-rules');
const { createDesktopOwnerAccess, createReconnectCoordinator, safeReturnPath } = require('../public/js/desktop-auth-bootstrap');
const { createMobilePrincipalAccess, createPreparationRetry } = require('../public/m/principal-access');
const principalUiPolicy = require('../public/m/principal-ui-policy');
function outboxIdbFixture(options = {}) {
  const rows = new Map();
  const txs = [];
  let opens = 0;
  let closes = 0;
  const idb = {
    open() {
      opens += 1;
      const req = {};
      queueMicrotask(() => {
        req.result = {
          objectStoreNames: { contains: () => true },
          close() { closes += 1; },
          transaction() {
            let completionScheduled = false;
            const complete = () => {
              if (options.holdWrite || options.holdRead || completionScheduled) return;
              completionScheduled = true;
              queueMicrotask(() => tx.oncomplete?.());
            };
            const tx = {
              error: null,
              objectStore() {
                return {
                  getAll() {
                    const request = {};
                    queueMicrotask(() => {
                      if (options.readError) { request.onerror?.(); return; }
                      request.result = [...rows.values()];
                      request.onsuccess?.();
                      complete();
                    });
                    return request;
                  },
                  clear() { rows.clear(); complete(); },
                  put(row) { rows.set(row.id, structuredClone(row)); complete(); },
                };
              },
              abort() { tx.onabort?.(); },
            };
            txs.push(tx);
            return tx;
          },
        };
        req.onsuccess?.();
      });
      return req;
    },
  };
  return { idb, rows, txs, opened: () => opens, closed: () => closes };
}
function loadOutboxPersistence() {
  return require('../public/m/outbox-persistence');
}
function ownerFixture(options = {}) {
  const calls = [];
  const sockets = [];
  const location = { origin: 'https://ctm.example.test', protocol: 'https:', host: 'ctm.example.test', pathname: '/' };
  const fakeWindow = {
    location,
    document: options.document,
    URL,
    Headers,
    Request,
    fetch: async (input, init = {}) => {
      const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
      const method = String(init.method || (input && input.method) || 'GET').toUpperCase();
      calls.push({ url, method, init, input });
      if (url.pathname === '/api/auth/owner/activity' && options.activityError) throw new Error('network unavailable');
      if (url.pathname === '/api/auth/owner/activity' && options.activityResponse) return options.activityResponse;
      if (url.pathname === '/api/auth/microsoft/logout' && options.logoutResponse) return options.logoutResponse;
      if (options.responses && options.responses[url.pathname]) return options.responses[url.pathname];
      const payload = url.pathname === '/api/auth/owner/status'
        ? (options.status || { configured: true })
        : url.pathname === '/api/auth/me'
          ? (options.identity || { auth: { authenticated: true, source: 'microsoft-owner-session' } })
          : url.pathname === '/api/auth/owner/session'
            ? { csrfToken: 'csrf-fixture', sessionId: 'session-fixture', expiresAt: '2030-01-01T00:00:00Z', displayLabel: 'Owner' }
            : url.pathname === '/api/auth/ws-ticket'
              ? { ticket: `ticket-${calls.filter((call) => call.url.pathname === '/api/auth/ws-ticket').length}` }
              : { ok: true };
      return { ok: true, status: 200, json: async () => payload };
    },
    WebSocket: class FakeWebSocket {
      constructor(url, protocols) { this.url = url; this.protocols = protocols; sockets.push(this); }
    },
  };
  const access = createDesktopOwnerAccess({ window: fakeWindow, legacyToken: 'old-device-token', ...(options.deps || {}) });
  return { access, calls, location, sockets, window: fakeWindow };
}
test('mobile private API owns its controller until the held response body finishes', async () => {
  const { createMobilePrivateApi } = require('../public/m/private-api');
  const lease = Object.freeze({ id: 'lease-a' });
  const controllers = new Set();
  let current = true;
  let releaseJson;
  let signalSeen;
  const externalListeners = new Set();
  const externalSignal = { aborted: false, addEventListener: (_type, listener) => externalListeners.add(listener),
    removeEventListener: (_type, listener) => externalListeners.delete(listener) };
  const invalidateScope = () => { current = false; for (const controller of controllers) controller.abort(); };
  const body = new Promise((resolve) => { releaseJson = resolve; });
  const api = createMobilePrivateApi({
    window: { location: { origin: 'https://phone.example.test' } },
    getLease: () => lease,
    isReady: () => current,
    privateLeaseCurrent: (candidate) => candidate === lease && current,
    getRuntime: () => ({ verifyCurrent: async () => current }),
    invalidate: invalidateScope,
    privateRequestControllers: controllers,
    getRawPrincipalFetch: () => null,
    getFetch: () => async (_path, options) => {
      signalSeen = options.signal;
      return { ok: true, headers: { get: () => null }, json: () => body };
    },
    origin: 'https://phone.example.test',
    responseErrorMessage: (_json, fallback) => fallback,
    parseRetryAfterMs: () => 0,
    handleMobileAuthError: () => { throw new Error('stale response must not run auth UI'); },
    privateScopeChangedError: () => Object.assign(new Error('stale'), { code: 'private_scope_changed' }),
  });

  const pending = api.request('/api/private/data', { signal: externalSignal });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controllers.size, 1, 'request controller remains owned after fetch headers');
  assert.equal(externalListeners.size, 1, 'external abort listener remains owned while body is pending');
  invalidateScope();
  assert.equal(signalSeen.aborted, true);
  assert.equal(externalListeners.size, 1, 'caller invalidation does not release body-lifetime listener early');
  const newerController = new AbortController();
  controllers.add(newerController);
  releaseJson({ private: 'late' });
  await assert.rejects(pending, (error) => error.code === 'private_scope_changed');
  assert.deepEqual([...controllers], [newerController], 'stale cleanup removes only its own controller');
  assert.equal(externalListeners.size, 0);
});
test('mobile private API keeps a same-lease response successful and cleans up when fetch rejects', async () => {
  const { createMobilePrivateApi } = require('../public/m/private-api');
  const lease = Object.freeze({ id: 'lease-positive' });
  const controllers = new Set();
  let releaseJson, failFetch = false;
  const body = new Promise((resolve) => { releaseJson = resolve; });
  const dependencies = {
    window: { location: { origin: 'https://phone.example.test' } },
    getLease: () => lease, isReady: () => true, privateLeaseCurrent: (candidate) => candidate === lease,
    getRuntime: () => ({ verifyCurrent: async () => true, matchesAuth: () => true, matchesInstance: () => true }),
    invalidate: () => assert.fail('same-lease response must stay current'), privateRequestControllers: controllers,
    getRawPrincipalFetch: () => null, responseErrorMessage: (_json, fallback) => fallback,
    parseRetryAfterMs: () => 0, handleMobileAuthError: () => {},
    privateScopeChangedError: () => Object.assign(new Error('stale'), { code: 'private_scope_changed' }),
    getFetch: () => async (_path, options) => {
      if (failFetch) throw new Error('fetch failed');
      assert.ok(options.signal);
      return { ok: true, headers: { get: () => null }, json: () => body };
    },
  };
  const api = createMobilePrivateApi(dependencies);
  const pending = api.request('/api/private/data');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controllers.size, 1);
  releaseJson({ retained: true });
  assert.deepEqual(await pending, { retained: true });
  assert.equal(controllers.size, 0);

  failFetch = true;
  await assert.rejects(api.request('/api/private/data'), /fetch failed/);
  assert.equal(controllers.size, 0);
});
test('mobile private API preserves caller abort through a held body and keeps malformed JSON compatibility', async () => {
  const { createMobilePrivateApi } = require('../public/m/private-api');
  const lease = Object.freeze({ id: 'lease-abort' });
  const controllers = new Set();
  let releaseJson, enteredJson, malformed = false;
  const jsonEntered = new Promise((resolve) => { enteredJson = resolve; });
  const body = new Promise((resolve) => { releaseJson = resolve; });
  const api = createMobilePrivateApi({
    window: { location: { origin: 'https://phone.example.test' } }, getLease: () => lease,
    isReady: () => true, privateLeaseCurrent: (candidate) => candidate === lease,
    getRuntime: () => ({ verifyCurrent: async () => true }), invalidate: () => assert.fail('current scope must not invalidate'),
    privateRequestControllers: controllers, getRawPrincipalFetch: () => null,
    getFetch: () => async () => ({ ok: true, headers: { get: () => null }, json: () => {
      if (malformed) throw new SyntaxError('invalid JSON');
      enteredJson(); return body;
    } }),
    responseErrorMessage: (_json, fallback) => fallback, parseRetryAfterMs: () => 0,
    handleMobileAuthError: () => assert.fail('no HTTP error expected'),
    privateScopeChangedError: () => Object.assign(new Error('stale'), { code: 'private_scope_changed' }),
  });
  const caller = new AbortController();
  const request = api.request('/api/private/data', { signal: caller.signal });
  await jsonEntered;
  const reason = new Error('caller cancelled request');
  caller.abort(reason);
  releaseJson({ tooLate: true });
  await assert.rejects(request, (error) => error === reason);
  assert.equal(controllers.size, 0);

  malformed = true;
  assert.equal(await api.request('/api/private/data'), null, 'ordinary malformed JSON remains a null payload');
  assert.equal(controllers.size, 0);
});
test('mobile private API observes timeout during held JSON and abort during held final verification', async (t) => {
  const { createMobilePrivateApi } = require('../public/m/private-api');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lease = Object.freeze({ id: 'lease-final-verify' });
  const controllers = new Set();
  let enteredJson, releaseJson, verifyCount = 0, enteredVerify, releaseVerify, holdVerification = false;
  const jsonReached = new Promise((resolve) => { enteredJson = resolve; });
  const body = new Promise((resolve) => { releaseJson = resolve; });
  const verifyReached = new Promise((resolve) => { enteredVerify = resolve; });
  const verification = new Promise((resolve) => { releaseVerify = resolve; });
  const firstRuntime = { verifyCurrent: async () => {
    if (++verifyCount === 2 && holdVerification) { enteredVerify(); return verification; }
    return true;
  } };
  let currentRuntime = firstRuntime;
  const api = createMobilePrivateApi({
    window: { location: { origin: 'https://phone.example.test' } }, getLease: () => lease,
    isReady: () => true, privateLeaseCurrent: (candidate) => candidate === lease,
    getRuntime: () => currentRuntime, invalidate: () => assert.fail('scope remains current'),
    privateRequestControllers: controllers, getRawPrincipalFetch: () => null,
    getFetch: () => async () => ({ ok: true, headers: { get: () => null }, json: () => { enteredJson(); return body; } }),
    responseErrorMessage: (_json, fallback) => fallback, parseRetryAfterMs: () => 0,
    handleMobileAuthError: () => assert.fail('no HTTP error expected'),
    privateScopeChangedError: () => Object.assign(new Error('stale'), { code: 'private_scope_changed' }),
  });
  const timed = api.request('/api/private/data', { timeoutMs: 250 });
  await jsonReached;
  t.mock.timers.tick(250);
  releaseJson({ timedOut: true });
  await assert.rejects(timed, (error) => error?.name === 'TimeoutError');
  assert.equal(controllers.size, 0);

  verifyCount = 0;
  holdVerification = true;
  const caller = new AbortController();
  const verifying = api.request('/api/private/data', { signal: caller.signal });
  await jsonReached;
  let replacementVerifyCalls = 0;
  currentRuntime = { verifyCurrent: async () => { replacementVerifyCalls += 1; throw new Error('replacement runtime must not be captured'); } };
  releaseJson({ heldForVerify: true });
  await verifyReached;
  const reason = new Error('aborted during final verification');
  caller.abort(reason);
  releaseVerify(true);
  await assert.rejects(verifying, (error) => error === reason);
  assert.equal(controllers.size, 0);
  assert.equal(replacementVerifyCalls, 0);
});
test('mobile private API gives a stale captured lease precedence when the held fetch rejects', async () => {
  const { createMobilePrivateApi } = require('../public/m/private-api');
  const lease = Object.freeze({ id: 'lease-fetch-stale' });
  const controllers = new Set();
  let current = true, rejectFetch, markFetchEntered, failureCount = 0;
  const fetchEntered = new Promise((resolve) => { markFetchEntered = resolve; });
  const api = createMobilePrivateApi({
    window: { location: { origin: 'https://phone.example.test' } }, getLease: () => lease,
    isReady: () => current, privateLeaseCurrent: (candidate) => candidate === lease && current,
    getRuntime: () => ({ verifyCurrent: async () => true }),
    invalidate: () => { current = false; for (const controller of controllers) controller.abort(); },
    privateRequestControllers: controllers, getRawPrincipalFetch: () => null,
    getFetch: () => () => new Promise((_resolve, reject) => { rejectFetch = reject; markFetchEntered(); }),
    responseErrorMessage: (_json, fallback) => fallback, parseRetryAfterMs: () => 0,
    handleMobileAuthError: () => { failureCount += 1; },
    privateScopeChangedError: () => Object.assign(new Error('stale'), { code: 'private_scope_changed' }),
  });
  const pending = api.request('/api/private/data');
  await fetchEntered;
  const [ownedController] = controllers;
  current = false;
  ownedController.abort();
  const newerController = new AbortController();
  controllers.add(newerController);
  rejectFetch(new DOMException('aborted', 'AbortError'));
  await assert.rejects(pending, (error) => error.code === 'private_scope_changed');
  assert.equal(failureCount, 0);
  assert.deepEqual([...controllers], [newerController]);

  current = true;
  const liveFailure = new Error('network unavailable');
  rejectFetch = null;
  const liveApi = createMobilePrivateApi({
    window: { location: { origin: 'https://phone.example.test' } }, getLease: () => lease,
    isReady: () => true, privateLeaseCurrent: (candidate) => candidate === lease,
    getRuntime: () => ({ verifyCurrent: async () => true }), invalidate: () => assert.fail('live network error must not invalidate'),
    privateRequestControllers: controllers, getRawPrincipalFetch: () => null,
    getFetch: () => async () => { throw liveFailure; },
    responseErrorMessage: (_json, fallback) => fallback, parseRetryAfterMs: () => 0,
    handleMobileAuthError: () => assert.fail('fetch rejection is not an HTTP auth response'),
    privateScopeChangedError: () => Object.assign(new Error('stale'), { code: 'private_scope_changed' }),
  });
  await assert.rejects(liveApi.request('/api/private/data'), (error) => error === liveFailure);
  assert.deepEqual([...controllers], [newerController]);
  controllers.clear();
});
test('mobile private API scopes a rejected final verification without replacing a live verification error', async () => {
  const { createMobilePrivateApi } = require('../public/m/private-api');
  const lease = Object.freeze({ id: 'lease-verify-reject' });
  const controllers = new Set();
  let current = true, calls = 0, rejectVerification, markVerification;
  const waitForVerification = () => new Promise((resolve) => { markVerification = resolve; });
  const verifyFailure = new Error('verification transport failed');
  const runtime = { verifyCurrent: async () => {
    if (++calls === 2) {
      markVerification?.();
      return new Promise((_resolve, reject) => { rejectVerification = reject; });
    }
    return true;
  } };
  const api = createMobilePrivateApi({
    window: { location: { origin: 'https://phone.example.test' } }, getLease: () => lease,
    isReady: () => current, privateLeaseCurrent: (candidate) => candidate === lease && current,
    getRuntime: () => runtime, invalidate: () => assert.fail('a retired different lease must not invalidate'),
    privateRequestControllers: controllers, getRawPrincipalFetch: () => null,
    getFetch: () => async () => ({ ok: true, headers: { get: () => null }, json: async () => ({ retained: true }) }),
    responseErrorMessage: (_json, fallback) => fallback, parseRetryAfterMs: () => 0,
    handleMobileAuthError: () => assert.fail('verification error is not an HTTP response'),
    privateScopeChangedError: () => Object.assign(new Error('stale'), { code: 'private_scope_changed' }),
  });
  const firstVerify = waitForVerification();
  const pending = api.request('/api/private/data');
  await firstVerify;
  current = false;
  rejectVerification(verifyFailure);
  await assert.rejects(pending, (error) => error.code === 'private_scope_changed');
  assert.equal(controllers.size, 0);

  current = true;
  calls = 0;
  const secondVerify = waitForVerification();
  const livePending = api.request('/api/private/data');
  await secondVerify;
  rejectVerification(verifyFailure);
  await assert.rejects(livePending, (error) => error === verifyFailure);
  assert.equal(controllers.size, 0);
});
test('mobile private API preserves every falsy native abort reason from held JSON and final verification', async () => {
  const { createMobilePrivateApi } = require('../public/m/private-api');
  const reasons = [null, 0, false, ''];
  for (const reason of reasons) {
    const lease = Object.freeze({ id: `lease-json-${String(reason)}` });
    const controllers = new Set();
    let releaseJson, markJsonEntered;
    const body = new Promise((resolve) => { releaseJson = resolve; });
    const entered = new Promise((resolve) => { markJsonEntered = resolve; });
    const api = createMobilePrivateApi({
      window: { location: { origin: 'https://phone.example.test' } }, getLease: () => lease,
      isReady: () => true, privateLeaseCurrent: (candidate) => candidate === lease,
      getRuntime: () => ({ verifyCurrent: async () => true }), invalidate: () => assert.fail('live scope remains current'),
      privateRequestControllers: controllers, getRawPrincipalFetch: () => null,
      getFetch: () => async () => ({ ok: true, headers: { get: () => null }, json: () => { markJsonEntered(); return body; } }),
      responseErrorMessage: (_json, fallback) => fallback, parseRetryAfterMs: () => 0,
      handleMobileAuthError: () => assert.fail('no auth UI on abort'),
      privateScopeChangedError: () => Object.assign(new Error('stale'), { code: 'private_scope_changed' }),
    });
    const caller = new AbortController();
    const pending = api.request('/api/private/data', { signal: caller.signal });
    await entered;
    caller.abort(reason);
    releaseJson({ ignored: true });
    await pending.then(() => assert.fail('aborted request resolved'), (error) => assert.strictEqual(error, reason));
    assert.equal(controllers.size, 0);
  }

  const lease = Object.freeze({ id: 'lease-final-falsy' });
  const controllers = new Set();
  let verificationCount = 0, releaseVerify, markVerifyEntered;
  const verification = new Promise((resolve) => { releaseVerify = resolve; });
  const enteredVerify = new Promise((resolve) => { markVerifyEntered = resolve; });
  const api = createMobilePrivateApi({
    window: { location: { origin: 'https://phone.example.test' } }, getLease: () => lease,
    isReady: () => true, privateLeaseCurrent: (candidate) => candidate === lease,
    getRuntime: () => ({ verifyCurrent: async () => {
      if (++verificationCount === 2) { markVerifyEntered(); return verification; }
      return true;
    } }),
    invalidate: () => assert.fail('live scope remains current'), privateRequestControllers: controllers,
    getRawPrincipalFetch: () => null, getFetch: () => async () => ({ ok: true, json: async () => ({ ok: true }) }),
    responseErrorMessage: (_json, fallback) => fallback, parseRetryAfterMs: () => 0,
    handleMobileAuthError: () => assert.fail('no auth UI on abort'),
    privateScopeChangedError: () => Object.assign(new Error('stale'), { code: 'private_scope_changed' }),
  });
  const caller = new AbortController();
  const pending = api.request('/api/private/data', { signal: caller.signal });
  await enteredVerify;
  caller.abort(0);
  releaseVerify(true);
  await pending.then(() => assert.fail('aborted final verification resolved'), (error) => assert.strictEqual(error, 0));
  assert.equal(controllers.size, 0);
});
test('mobile private API gives abort precedence when final verification rejects', async (t) => {
  const { createMobilePrivateApi } = require('../public/m/private-api');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = async ({ abort, timeoutMs = 0, reasonFor }) => {
    const lease = Object.freeze({ id: 'lease-final-verify-reject' });
    const controllers = new Set();
    let verifyCount = 0, rejectVerification, markEntered;
    const entered = new Promise((resolve) => { markEntered = resolve; });
    const verifyFailure = new Error('final verification failed');
    const runtime = { verifyCurrent: async () => {
      if (++verifyCount === 2) {
        return new Promise((_resolve, reject) => { rejectVerification = reject; markEntered(); });
      }
      return true;
    } };
    const api = createMobilePrivateApi({
      window: { location: { origin: 'https://phone.example.test' } }, getLease: () => lease,
      isReady: () => true, privateLeaseCurrent: (candidate) => candidate === lease,
      getRuntime: () => runtime, invalidate: () => assert.fail('aborted request must not invalidate'),
      privateRequestControllers: controllers, getRawPrincipalFetch: () => null,
      getFetch: () => async () => ({ ok: true, headers: { get: () => null }, json: async () => ({ retained: true }) }),
      responseErrorMessage: (_json, fallback) => fallback, parseRetryAfterMs: () => 0,
      handleMobileAuthError: () => assert.fail('verification rejection is not an HTTP response'),
      privateScopeChangedError: () => Object.assign(new Error('stale'), { code: 'private_scope_changed' }),
    });
    const caller = new AbortController();
    const listeners = new Set();
    const signal = caller.signal;
    const nativeAdd = signal.addEventListener.bind(signal);
    const nativeRemove = signal.removeEventListener.bind(signal);
    signal.addEventListener = (type, listener, options) => {
      if (type === 'abort') listeners.add(listener);
      nativeAdd(type, listener, options);
    };
    signal.removeEventListener = (type, listener, options) => {
      if (type === 'abort') listeners.delete(listener);
      nativeRemove(type, listener, options);
    };
    const pending = api.request('/api/private/data', { signal, timeoutMs });
    await entered;
    const [ownedController] = controllers;
    const newerController = new AbortController();
    controllers.add(newerController);
    if (abort === 'timeout') {
      t.mock.timers.tick(timeoutMs);
      reasonFor = ownedController.signal.reason;
    } else {
      abort(caller);
      reasonFor = signal.reason;
    }
    rejectVerification(verifyFailure);
    await pending.then(() => assert.fail('rejected final verification resolved'), (error) => assert.strictEqual(error, reasonFor));
    assert.deepEqual([...controllers], [newerController]);
    assert.equal(listeners.size, 0);
  };

  for (const reason of [null, 0, false, '']) {
    await run({ abort: (caller) => caller.abort(reason) });
  }
  await run({ abort: (caller) => caller.abort() });
  await run({ abort: 'timeout', timeoutMs: 250 });
});
test('mobile private API preserves native default AbortError and a handled current HTTP auth failure', async () => {
  const { createMobilePrivateApi } = require('../public/m/private-api');
  const lease = Object.freeze({ id: 'lease-default-abort' });
  const controllers = new Set();
  let releaseJson, markJsonEntered;
  const body = new Promise((resolve) => { releaseJson = resolve; });
  const entered = new Promise((resolve) => { markJsonEntered = resolve; });
  let current = true, handled = null;
  const api = createMobilePrivateApi({
    window: { location: { origin: 'https://phone.example.test' } }, getLease: () => lease,
    isReady: () => current, privateLeaseCurrent: (candidate) => candidate === lease && current,
    getRuntime: () => ({ verifyCurrent: async () => true }), invalidate: () => { current = false; },
    privateRequestControllers: controllers, getRawPrincipalFetch: () => null,
    getFetch: () => async () => ({ ok: true, headers: { get: () => null }, json: () => { markJsonEntered(); return body; } }),
    responseErrorMessage: (_json, fallback) => fallback, parseRetryAfterMs: () => 0,
    handleMobileAuthError: (error) => { handled = error; current = false; },
    privateScopeChangedError: () => Object.assign(new Error('stale'), { code: 'private_scope_changed' }),
  });
  const caller = new AbortController();
  const pending = api.request('/api/private/data', { signal: caller.signal });
  await entered;
  caller.abort();
  const nativeReason = caller.signal.reason;
  releaseJson({ ignored: true });
  await pending.then(() => assert.fail('aborted request resolved'), (error) => assert.strictEqual(error, nativeReason));
  assert.equal(nativeReason.name, 'AbortError');

  current = true;
  const httpApi = createMobilePrivateApi({
    window: { location: { origin: 'https://phone.example.test' } }, getLease: () => lease,
    isReady: () => true, privateLeaseCurrent: (candidate) => candidate === lease,
    getRuntime: () => ({ verifyCurrent: async () => true }), invalidate: () => assert.fail('HTTP handler owns this transition'),
    privateRequestControllers: controllers, getRawPrincipalFetch: () => null,
    getFetch: () => async () => ({ ok: false, status: 403, headers: { get: () => null }, json: async () => ({ error: 'forbidden' }) }),
    responseErrorMessage: () => 'Forbidden', parseRetryAfterMs: () => 0,
    handleMobileAuthError: (error) => { handled = error; current = false; },
    privateScopeChangedError: () => Object.assign(new Error('stale'), { code: 'private_scope_changed' }),
  });
  await httpApi.request('/api/private/data').then(() => assert.fail('HTTP denial resolved'), (error) => {
    assert.strictEqual(error, handled);
    assert.equal(error.status, 403);
    assert.equal(error.message, 'Forbidden');
  });
  assert.equal(controllers.size, 0);
});
test('mobile bootstrap API rejects stale null-lease auth responses before current auth handling', async () => {
  const { createMobilePrivateApi } = require('../public/m/private-api');
  const operationB = {};
  let currentOperation = null, releaseFetch, markFetchEntered, authCallbacks = 0, jsonReads = 0;
  const fetchEntered = new Promise((resolve) => { markFetchEntered = resolve; });
  const heldFetch = new Promise((resolve) => { releaseFetch = resolve; });
  const deps = {
    window: { location: { origin: 'https://phone.example.test' } }, getLease: () => null,
    isReady: () => false, privateLeaseCurrent: () => false, getRuntime: () => null,
    getPreparationOperation: () => currentOperation,
    invalidate: () => assert.fail('null-lease bootstrap response cannot invalidate a runtime'),
    privateRequestControllers: new Set(), getRawPrincipalFetch: () => null,
    getFetch: () => async () => { markFetchEntered(); return heldFetch; },
    responseErrorMessage: (_json, fallback) => fallback, parseRetryAfterMs: () => 0,
    handleMobileAuthError: () => { authCallbacks += 1; },
    privateScopeChangedError: () => Object.assign(new Error('Private state changed'), { code: 'private_scope_changed' }),
  };
  const api = createMobilePrivateApi(deps);
  const pending = api.request('/api/auth/me');
  await fetchEntered;
  currentOperation = operationB;
  releaseFetch({ ok: false, status: 401, headers: { get: () => null }, json: async () => { jsonReads += 1; return { error: 'unauthorized', auth_error: 'missing_token' }; } });
  await assert.rejects(pending, (error) => error.code === 'private_scope_changed');
  assert.equal(authCallbacks, 0, 'retired operation cannot invoke B auth handling');
  assert.equal(jsonReads, 0, 'retired response is discarded before parsing or publishing it');

  currentOperation = operationB;
  let handledError = null;
  const currentApi = createMobilePrivateApi({ ...deps,
    getPreparationOperation: () => operationB,
    getFetch: () => async () => ({ ok: false, status: 401, headers: { get: () => null },
      json: async () => ({ error: 'unauthorized', auth_error: 'missing_token' }) }),
    handleMobileAuthError: (error) => { authCallbacks += 1; handledError = error; },
  });
  await currentApi.request('/api/auth/me').then(() => assert.fail('current 401 must remain an HTTP error'), (error) => {
    assert.strictEqual(error, handledError);
    assert.equal(error.status, 401);
    assert.equal(error.payload.auth_error, 'missing_token');
  });
  assert.equal(authCallbacks, 1, 'current genuine 401 retains its existing auth taxonomy');
});
test('mobile private cache does not publish rows when its captured lease turns stale during a read', () => {
  const { createMobilePrivateCache } = require('../public/m/private-cache');
  const lease = Object.freeze({ epoch: 1 });
  let current = true;
  let renders = 0;
  const state = { sessions: [], standupRevision: '', standupGeneratedAt: '', sessionsFromCache: false, cacheBlockedByAuth: false };
  const cache = createMobilePrivateCache({
    state,
    limits: { sessionCacheMaxAgeMs: 7 * 24 * 60 * 60 * 1000, sessionCacheFreshAgeMs: 12 * 60 * 60 * 1000, sessionCacheMaxSessions: 10 },
    getCapturedStorage: () => ({ lease, storage: { getItem: () => {
      current = false;
      return JSON.stringify({ updatedAt: Date.now(), complete: true, revision: 'must-not-publish', sessions: [{ id: 'stale-session', title: 'stale private row' }] });
    } } }),
    isCurrent: (candidate) => candidate === lease && current,
    dependencies: { render: () => { renders += 1; } },
  });

  assert.equal(cache.restoreSessionSnapshot(), false);
  assert.deepEqual(state.sessions, []);
  assert.equal(state.standupRevision, '');
  assert.equal(renders, 0);
});
test('mobile outbox persistence does not open IndexedDB when its current predicate disposes the factory', async () => {
  const persistence = loadOutboxPersistence();
  const fixture = outboxIdbFixture();
  let checks = 0;
  let store;
  store = persistence.createOutboxPersistence({
    getIndexedDB: () => fixture.idb, dbName: 'db', version: 1, storeName: 'remoteOutbox',
    normalizeEntry: (entry) => entry,
    isCurrent: () => {
      checks += 1;
      if (checks === 2) store.dispose();
      return true;
    },
  });
  assert.equal(await store.read(), undefined);
  assert.equal(fixture.opened(), 0);
});
test('mobile outbox persistence rechecks scope after its IndexedDB getter invalidates the factory', async () => {
  const persistence = loadOutboxPersistence();
  const fixture = outboxIdbFixture();
  let store;
  store = persistence.createOutboxPersistence({
    getIndexedDB: () => { store.dispose(); return fixture.idb; },
    dbName: 'db', version: 1, storeName: 'remoteOutbox',
    normalizeEntry: (entry) => entry,
  });
  assert.equal(await store.read(), undefined);
  assert.equal(fixture.opened(), 0);
});
test('mobile outbox read publishes request data only after readonly transaction completion', async () => {
  const persistence = loadOutboxPersistence();
  const fixture = outboxIdbFixture({ holdRead: true });
  fixture.rows.set('row-a', { id: 'row-a', body: { text: 'durable' } });
  const store = persistence.createOutboxPersistence({
    getIndexedDB: () => fixture.idb, dbName: 'db', version: 1, storeName: 'remoteOutbox',
    normalizeEntry: (entry) => entry,
  });
  let settled = false;
  const result = store.read().then((value) => { settled = true; return value; });
  await new Promise((resolve) => queueMicrotask(resolve));
  await new Promise((resolve) => queueMicrotask(resolve));
  assert.equal(settled, false);
  fixture.txs[0].oncomplete();
  assert.deepEqual(await result, [{ id: 'row-a', body: { text: 'durable' } }]);
  store.dispose();
});
test('mobile outbox write resolves only after commit and captures an immutable serialized snapshot', async () => {
  const persistence = loadOutboxPersistence();
  const fixture = outboxIdbFixture({ holdWrite: true });
  const store = persistence.createOutboxPersistence({
    getIndexedDB: () => fixture.idb, dbName: 'db', version: 1, storeName: 'remoteOutbox',
    normalizeEntry: (entry) => entry,
  });
  const source = [{ id: 'row-a', body: { text: 'captured' } }];
  let settled = false;
  const result = store.write(source).then((value) => { settled = true; return value; });
  source[0].body.text = 'mutated';
  await new Promise((resolve) => queueMicrotask(resolve));
  await new Promise((resolve) => queueMicrotask(resolve));
  assert.equal(settled, false);
  assert.equal(fixture.rows.get('row-a')?.body.text, 'captured');
  fixture.txs[0].oncomplete();
  assert.equal(await result, true);
  store.dispose();
});
test('mobile outbox writes serialize snapshots and a failed write does not poison a later write', async () => {
  const persistence = loadOutboxPersistence();
  const fixture = outboxIdbFixture({ holdWrite: true });
  const store = persistence.createOutboxPersistence({
    getIndexedDB: () => fixture.idb, dbName: 'db', version: 1, storeName: 'remoteOutbox',
    normalizeEntry: (entry) => entry,
  });
  const first = store.write([{ id: 'first' }]);
  const second = store.write([{ id: 'second' }]);
  await new Promise((resolve) => queueMicrotask(resolve));
  await new Promise((resolve) => queueMicrotask(resolve));
  assert.equal(fixture.txs.length, 1);
  fixture.txs[0].onabort();
  await assert.rejects(first, /indexeddb_write_failed/);
  await new Promise((resolve) => queueMicrotask(resolve));
  await new Promise((resolve) => queueMicrotask(resolve));
  assert.equal(fixture.txs.length, 2);
  fixture.txs[1].oncomplete();
  assert.equal(await second, true);
  assert.deepEqual([...fixture.rows.keys()], ['second']);
  store.dispose();
});
test('mobile outbox disposed persistence closes late-opened databases without publishing', async () => {
  const persistence = loadOutboxPersistence();
  let request;
  const idb = { open() { request = {}; return request; } };
  const store = persistence.createOutboxPersistence({
    getIndexedDB: () => idb, dbName: 'db', version: 1, storeName: 'remoteOutbox',
    normalizeEntry: (entry) => entry,
  });
  const pending = store.read();
  store.dispose();
  let closed = false;
  request.result = {
    close() { closed = true; },
    transaction() { throw new Error('must_not_open_transaction'); },
  };
  request.onsuccess();
  assert.equal(await pending, undefined);
  assert.equal(closed, true);
});
test('mobile outbox read failure closes its database and uses a fixed failure', async () => {
  const persistence = loadOutboxPersistence();
  const fixture = outboxIdbFixture({ readError: true });
  const store = persistence.createOutboxPersistence({
    getIndexedDB: () => fixture.idb, dbName: 'db', version: 1, storeName: 'remoteOutbox',
    normalizeEntry: (entry) => entry,
  });
  await assert.rejects(store.read(), { message: 'indexeddb_read_failed' });
  assert.equal(fixture.closed(), 1);
  store.dispose();
});
test('mobile outbox disposal aborts a held transaction without publishing its rows', async () => {
  const persistence = loadOutboxPersistence();
  const fixture = outboxIdbFixture({ holdRead: true });
  fixture.rows.set('row-a', { id: 'row-a', body: { text: 'preserved' } });
  const store = persistence.createOutboxPersistence({
    getIndexedDB: () => fixture.idb, dbName: 'db', version: 1, storeName: 'remoteOutbox',
    normalizeEntry: (entry) => entry,
  });
  const pending = store.read();
  await new Promise((resolve) => queueMicrotask(resolve));
  await new Promise((resolve) => queueMicrotask(resolve));
  store.dispose();
  assert.equal(await pending, undefined);
  assert.equal(fixture.rows.get('row-a').body.text, 'preserved');
  assert.ok(fixture.closed() >= 1);
});
test('mobile owner UI policy requires authenticated live owner identity and shared owner mode', () => {
  const ownerAuth = {
    authenticated: true,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'owner-session-a',
    ownerGeneration: 2,
    isLoopback: false,
    stepUpFresh: false,
    scopes: ['read', 'respond', 'create', 'admin'],
  };
  assert.equal(principalUiPolicy.isOwnerPresentation(ownerAuth, true), true);
  assert.equal(principalUiPolicy.isOwnerPresentation(ownerAuth, false), false);
  for (const malformed of [
    { ...ownerAuth, authenticated: false },
    { ...ownerAuth, source: 'device-token' },
    { ...ownerAuth, principal: { kind: 'phone' } },
    { ...ownerAuth, ownerSessionId: '   ' },
    { ...ownerAuth, ownerSessionId: ' owner-session-a ' },
    { ...ownerAuth, ownerSessionId: 'x'.repeat(129) },
    { ...ownerAuth, ownerGeneration: -1 },
    { ...ownerAuth, ownerGeneration: 1.5 },
    { ...ownerAuth, isLoopback: true },
  ]) assert.equal(principalUiPolicy.isOwnerPresentation(malformed, true), false);
  assert.equal(principalUiPolicy.isOwnerPresentation({ ...ownerAuth, source: 'microsoft-owner-session', principal: undefined }, true), false);
  assert.equal(principalUiPolicy.isOwnerPresentation({ ...ownerAuth, tokenLabel: 'Microsoft owner' }, true), true);
  assert.equal(principalUiPolicy.isOwnerPresentation({ ...ownerAuth, principal: { kind: 'phone' }, deviceId: 'synthetic-owner-device' }, true), false);
});
// The `needsPhoneStepUp` truth table was removed with the passkey ceremony it described:
// public/m/principal-ui-policy.js no longer exports `needsPhoneStepUp`, so there is no bypass left to test.

test('mobile owner push eligibility stays unsupported ahead of phone and browser capability checks', () => {
  assert.deepEqual(principalUiPolicy.pushEligibilitySummary({ ownerIntent: true, isDevice: true, pushActive: true, pushError: 'stale' }), {
    state: 'owner_unsupported', badge: 'Unavailable', canConfigure: false,
    message: 'Push notifications are unavailable for Microsoft owner sign-in.',
  });
});
test('mobile owner intent denies phone features from partial identity or either live shared helper', () => {
  const { isOwnerIntent } = require('../public/m/principal-ui-policy');
  assert.equal(isOwnerIntent({ source: 'microsoft-owner-session' }, false, false), true);
  assert.equal(isOwnerIntent({ principal: { kind: 'owner' } }, false, false), true);
  assert.equal(isOwnerIntent({}, true, false), true);
  assert.equal(isOwnerIntent({}, false, true), true);
  assert.equal(isOwnerIntent({ tokenLabel: 'Microsoft owner', deviceId: 'synthetic-owner-device' }, false, false), false);
});
test('mobile logout identity snapshots reject principal changes while preserving exact captured identity', () => {
  const { capturePrincipalIdentity, samePrincipalIdentity } = require('../public/m/principal-ui-policy');
  const phone = { source: 'device-token', deviceId: 'phone-a' };
  const owner = { source: 'microsoft-owner-session', principal: { kind: 'owner' }, ownerSessionId: 'owner-a', ownerGeneration: 3 };
  assert.equal(samePrincipalIdentity(capturePrincipalIdentity(phone), capturePrincipalIdentity(phone)), true);
  assert.equal(samePrincipalIdentity(capturePrincipalIdentity(phone), capturePrincipalIdentity(owner)), false);
  assert.equal(samePrincipalIdentity(capturePrincipalIdentity(owner), capturePrincipalIdentity({ ...owner, ownerGeneration: 4 })), false);
});
test('owner health presentation accepts only current verified owner health and preserves backend blockers', () => {
  const auth = {
    authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' },
    ownerSessionId: 'owner-session-a', ownerGeneration: 8, isLoopback: false, stepUpFresh: false,
  };
  const health = {
    can_act_now: true,
    auth: { source: 'microsoft-owner-session', principal: { kind: 'owner' }, owner_generation: 8 },
    direct_browser: { status: 'available' },
    push: { status: 'owner_unsupported' },
    blocking_sections: [],
  };
  assert.equal(principalUiPolicy.selectOwnerHealth(auth, health, true, false), health);
  assert.equal(principalUiPolicy.selectOwnerHealth(auth, { ...health, auth: { ...health.auth, source: 'device-token' } }, true, false), null);
  assert.equal(principalUiPolicy.selectOwnerHealth(auth, { ...health, auth: { ...health.auth, owner_generation: 7 } }, true, false), null);
  assert.equal(principalUiPolicy.selectOwnerHealth(auth, health, false, false), null);
  assert.equal(principalUiPolicy.selectOwnerHealth(auth, health, true, true), null);
  assert.equal(principalUiPolicy.ownerHealthTitle(health), 'Microsoft owner access ready');
  const blocked = { ...health, can_act_now: false, blocking_sections: [{ message: 'Owner session is not active.' }] };
  assert.equal(principalUiPolicy.ownerHealthTitle(blocked), 'Microsoft owner access needs attention');
  assert.equal(principalUiPolicy.ownerHealthMessage(blocked), 'Owner session is not active.');
  assert.match(principalUiPolicy.ownerHealthMessage(null), /server session authorization/);
  const chips = principalUiPolicy.phoneHealthChipModels(health, true, false, { status: 'clear' }).map(([label]) => label);
  assert.ok(chips.includes('Owner access pending'));
  assert.ok(chips.includes('Push unavailable'));
  assert.ok(chips.includes('Direct URL'));
  assert.ok(chips.includes('Queue clear'));
  assert.equal(chips.includes('Passkey on demand'), false);
});
test('terminal image drafts use narrow scopes and explicit paths retain remote step-up', () => {
  assert.equal(getHttpAuthRule('GET', '/api/sessions/s/image-drafts').scope, 'read');
  assert.equal(getHttpAuthRule('GET', '/api/sessions/s/image-drafts/a/content').scope, 'read');
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const path = method === 'POST' ? '/api/sessions/s/image-drafts' : '/api/sessions/s/image-drafts/a';
    const rule = getHttpAuthRule(method, path);
    assert.equal(rule.scope, 'respond');
    assert.equal(rule.stepUp, 'remote');
  }
  const uploadedDraft = getWsAuthRule('attach-image');
  assert.equal(uploadedDraft.scope, 'respond');
  assert.equal(uploadedDraft.stepUp, 'remote');
  const explicitReference = getWsAuthRule('attach-image-reference');
  assert.equal(explicitReference.scope, 'respond');
  assert.equal(explicitReference.stepUp, 'remote');
});
test('owner sign-in return paths accept only the two local desktop surfaces', () => {
  assert.equal(safeReturnPath('/'), '/');
  assert.equal(safeReturnPath('/setup.html'), '/setup.html');
  for (const unsafe of ['https://outside.example/', '//outside.example/', '/setup.html?next=https://outside.example/', '/admin']) {
    assert.equal(safeReturnPath(unsafe), '/');
  }
});
test('mobile principal preparation coalesces identity and leaves paired devices on the phone path', async () => {
  let releaseIdentity;
  const identityGate = new Promise((resolve) => { releaseIdentity = resolve; });
  const requests = [];
  const ownerAccess = { configure() {}, prepareDesktopAccess: async () => ({ mode: 'owner' }) };
  const win = {
    location: { origin: 'https://ctm.example.test' },
    fetch: async (input, init) => {
      requests.push({ input, init });
      await identityGate;
      return { ok: true, status: 200, json: async () => ({ auth: {
        authenticated: true, source: 'device-token', deviceId: 'phone-device',
      } }) };
    },
  };
  const principal = createMobilePrincipalAccess({ window: win, access: ownerAccess });
  const first = principal.prepare();
  const second = principal.prepare();
  assert.equal(first, second);
  releaseIdentity();
  assert.deepEqual(await first, { mode: 'device', auth: {
    authenticated: true, source: 'device-token', deviceId: 'phone-device',
  } });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].input, '/api/auth/me');
  assert.equal(requests[0].init.cache, 'no-store');
  assert.equal(requests[0].init.credentials, 'same-origin');
  assert.equal(ownerAccess.prepareCalls, undefined);
});
test('mobile principal prepares owner access once, then re-prepares on an owner-to-device transition', async () => {
  const requests = [];
  const modes = ['owner', 'owner', 'device'];
  const access = {
    configure() {},
    async prepareDesktopAccess() { this.mode = modes.shift(); return { mode: this.mode }; },
    async prepareReconnect() { return { mode: this.mode }; },
    openWebSocket() { return { protocols: ['ctm-ws-ticket', 'ctm-ticket-owner-once'] }; },
    getPrincipalKind() { return this.mode; },
    isOwnerActive() { return this.mode === 'owner'; },
    isMutationBlocked() { return false; },
  };
  const win = {
    location: { origin: 'https://ctm.example.test' },
    fetch: async (input, init) => {
      requests.push({ input, init });
      return { ok: true, status: 200, json: async () => ({ auth: {
      authenticated: true, source: 'microsoft-owner-session', ownerSessionId: 'mobile-owner-session-4', ownerGeneration: 4,
      } }) };
    },
  };
  const principal = createMobilePrincipalAccess({ window: win, access });
  const [one, two] = await Promise.all([principal.prepare(), principal.prepare()]);
  assert.deepEqual(one, two);
  assert.equal(access.mode, 'owner');
  assert.equal(principal.isOwnerActive(), true);
  assert.deepEqual(await principal.openWebSocket(), { protocols: ['ctm-ws-ticket', 'ctm-ticket-owner-once'] });
  await principal.observeIdentity({ authenticated: true, source: 'microsoft-owner-session', ownerSessionId: 'mobile-owner-session-4', ownerGeneration: 5 });
  assert.equal(access.mode, 'owner');
  assert.equal(principal.isOwnerActive(), true);
  await principal.observeIdentity({ authenticated: true, source: 'device-token', deviceId: 'phone-after-owner' });
  assert.equal(principal.getPrincipalKind(), 'device');
  assert.equal(principal.isOwnerActive(), false);
  assert.deepEqual(await principal.prepareSocket(), {
    mode: 'device',
    auth: { authenticated: true, source: 'device-token', deviceId: 'phone-after-owner' },
    socketMode: 'ticket',
  });
  assert.equal(requests.length, 1);
});
test('mobile socket preparation follows verified owner, loopback, and device identity transitions', async () => {
  const ownerAuth = { authenticated: true, isLoopback: true, source: 'microsoft-owner-session', ownerSessionId: 'owner-a', ownerGeneration: 1, deviceId: 'synthetic-owner-device' };
  const identity = { auth: ownerAuth };
  const fixture = ownerFixture({ identity });
  const principal = createMobilePrincipalAccess({ window: fixture.window, access: fixture.access });
  await principal.prepare();

  const refreshedOwnerAuth = { ...ownerAuth, deviceId: 'different-synthetic-device' };
  identity.auth = refreshedOwnerAuth;
  await principal.observeIdentity(refreshedOwnerAuth);
  assert.deepEqual(await principal.prepareSocket(), { mode: 'owner', auth: refreshedOwnerAuth, socketMode: 'owner' });
  assert.equal(fixture.calls.filter((call) => call.url.pathname === '/api/auth/ws-ticket').length, 1);

  const loopbackAuth = { authenticated: true, source: 'loopback', isLoopback: true, deviceId: 'loopback' };
  identity.auth = loopbackAuth;
  await principal.observeIdentity(loopbackAuth);
  assert.deepEqual(await principal.prepareSocket(), { mode: 'legacy', auth: loopbackAuth, socketMode: 'legacy' });

  const pairedDeviceAuth = { authenticated: true, source: 'device-token', deviceId: 'paired-device-a' };
  identity.auth = pairedDeviceAuth;
  await principal.observeIdentity(pairedDeviceAuth);
  assert.deepEqual(await principal.prepareSocket(), { mode: 'device', auth: pairedDeviceAuth, socketMode: 'ticket' });
  const replacementDeviceAuth = { ...pairedDeviceAuth, deviceId: 'paired-device-b' };
  identity.auth = replacementDeviceAuth;
  await principal.observeIdentity(replacementDeviceAuth);
  assert.deepEqual(await principal.prepareSocket(), { mode: 'device', auth: replacementDeviceAuth, socketMode: 'ticket' });
});
test('mobile socket preparation rejects unverified loopback hints', async () => {
  for (const auth of [
    { authenticated: false, source: 'loopback', isLoopback: true },
    { authenticated: true, source: 'legacy-remote-disabled', isLoopback: true },
  ]) {
    const principal = createMobilePrincipalAccess({
      window: { location: { origin: 'https://ctm.example.test' }, fetch: async () => ({ ok: true, status: 200, json: async () => ({ auth }) }) },
      access: { configure() {} },
    });
    assert.equal((await principal.prepareSocket()).socketMode, 'none');
  }
});
test('mobile socket preparation moves a paired device to owner mode after verified owner bootstrap', async () => {
  const deviceAuth = { authenticated: true, source: 'device-token', deviceId: 'paired-device-a' };
  const identity = { auth: deviceAuth };
  const fixture = ownerFixture({ identity });
  const principal = createMobilePrincipalAccess({ window: fixture.window, access: fixture.access });
  await principal.prepare();

  const ownerAuth = { authenticated: true, source: 'microsoft-owner-session', ownerSessionId: 'owner-b', ownerGeneration: 2 };
  identity.auth = ownerAuth;
  await principal.observeIdentity(ownerAuth);
  assert.deepEqual(await principal.prepareSocket(), { mode: 'owner', auth: ownerAuth, socketMode: 'owner' });
});
test('mobile principal preparation stays retryable when the initial identity request is unavailable', async () => {
  let attempts = 0;
  const win = {
    location: { origin: 'https://ctm.example.test' },
    fetch: async () => {
      attempts += 1;
      if (attempts === 1) return { ok: false, status: 503, json: async () => ({ error: 'owner_auth_unavailable' }) };
      return { ok: true, status: 200, json: async () => ({ auth: { authenticated: false } }) };
    },
  };
  const principal = createMobilePrincipalAccess({ window: win, access: { configure() {} } });
  await assert.rejects(principal.prepare(), (error) => error.status === 503);
  assert.deepEqual(await principal.prepare(), { mode: 'legacy', auth: { authenticated: false } });
  assert.equal(attempts, 2);
});
test('mobile principal reports each failed initial preparation once without swallowing it', async () => {
  const failures = [];
  let attempts = 0;
  const win = {
    location: { origin: 'https://ctm.example.test' },
    fetch: async () => {
      attempts += 1;
      if (attempts === 1) return { ok: false, status: 401, json: async () => ({ auth_error: 'owner_session_invalid' }) };
      return { ok: true, status: 200, json: async () => ({ auth: { authenticated: false } }) };
    },
  };
  const principal = createMobilePrincipalAccess({
    window: win,
    access: { configure() {} },
    onPreparationFailure: (error) => failures.push({ status: error.status, code: error.code }),
  });
  const [first, second] = await Promise.allSettled([principal.prepare(), principal.prepare()]);

  assert.equal(first.status, 'rejected');
  assert.equal(second.status, 'rejected');
  assert.equal(first.reason.status, 401);
  assert.equal(first.reason.code, 'owner_session_invalid');
  assert.deepEqual(failures, [{ status: 401, code: 'owner_session_invalid' }]);
  assert.deepEqual(await principal.prepare(), { mode: 'legacy', auth: { authenticated: false } });
  assert.equal(attempts, 2);
  assert.deepEqual(failures, [{ status: 401, code: 'owner_session_invalid' }]);
});

// One predicate gates each phone act
// by the scope its server rule needs, and every refusal names the access and where to grant it.
test('phoneCan gates each phone act by the scope the server rule needs', () => {
  const { phoneCan } = principalUiPolicy;
  assert.equal(phoneCan({ scopes: ['read', 'respond'] }, 'activate'), true);
  assert.equal(phoneCan({ scopes: ['read'] }, 'activate'), false);
  assert.equal(phoneCan({ scopes: ['read', 'respond'] }, 'newSession'), false);
  assert.equal(phoneCan({ scopes: ['create'] }, 'newSession'), true);
  assert.equal(phoneCan({ scopes: ['admin'] }, 'newSession'), true);
  assert.equal(phoneCan({ scopes: [] }, 'unknownAction'), true);
});

test('scopeLabel and phoneScopeHint name the missing access and the computer step', () => {
  const { scopeLabel, phoneScopeHint } = principalUiPolicy;
  assert.equal(scopeLabel('respond'), 'Respond');
  assert.equal(scopeLabel('CREATE'), 'Create');
  assert.equal(phoneScopeHint('create', 'Owner iPhone'),
    'This phone needs Create access. On your computer: Setup → Access → Owner iPhone → tick Create.');
  assert.equal(phoneScopeHint('respond', ''),
    'This phone needs Respond access. On your computer: Setup → Access → this phone → tick Respond.');
});
