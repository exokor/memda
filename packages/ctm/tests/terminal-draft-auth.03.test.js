'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const { authorize, getHttpAuthRule, getWsAuthRule } = require('../lib/auth-rules');
const { createDesktopOwnerAccess, createReconnectCoordinator, safeReturnPath } = require('../public/js/desktop-auth-bootstrap');
const { createMobilePrincipalAccess, createPreparationRetry } = require('../public/m/principal-access');
const {
  normalizeAuthCode, classifyIdentityResponse, classifyAuthSignal,
} = require('../public/js/auth-recovery-policy');
const { createRecoveryTrace } = require('../public/js/auth-recovery-trace');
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
      constructor(url, protocols) { this.url = url; this.protocols = protocols; this.closed = false; this.listeners = []; sockets.push(this); }
      addEventListener(type, handler) { if (type === 'close') this.listeners.push(handler); }
      close(event = { code: 1000, reason: '' }) { this.closed = true; for (const handler of this.listeners.slice()) handler(event); }
    },
  };
  const access = createDesktopOwnerAccess({ window: fakeWindow, legacyToken: 'old-device-token', ...(options.deps || {}) });
  return { access, calls, location, sockets, window: fakeWindow };
}
test('mobile principal retries a failed owner replacement using owner session id and generation without device id', async () => {
  const identity = { auth: {
    authenticated: true, source: 'microsoft-owner-session', ownerSessionId: 'owner-session-a', ownerGeneration: 1,
  } };
  const fixture = ownerFixture({ identity });
  const originalFetch = fixture.window.fetch;
  let failTicket = false;
  fixture.window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, fixture.location.origin);
    if (url.pathname === '/api/auth/ws-ticket' && failTicket) {
      failTicket = false;
      fixture.calls.push({ url, method: String(init.method || 'GET').toUpperCase(), init, input });
      return { ok: false, status: 503, json: async () => ({ error: 'owner_auth_unavailable' }) };
    }
    return originalFetch(input, init);
  };
  const principal = createMobilePrincipalAccess({ window: fixture.window, access: fixture.access });
  await principal.prepare();
  identity.auth = {
    authenticated: true, source: 'microsoft-owner-session', ownerSessionId: 'owner-session-b', ownerGeneration: 2,
  };
  failTicket = true;
  await assert.rejects(principal.observeIdentity(identity.auth), (error) => error.status === 503);
  assert.equal(principal.isOwnerActive(), true);
  assert.deepEqual(await principal.prepareSocket(), {
    mode: 'owner',
    auth: { authenticated: true, source: 'microsoft-owner-session', ownerSessionId: 'owner-session-a', ownerGeneration: 1 },
    socketMode: 'owner',
  });

  await principal.observeIdentity(identity.auth);
  assert.equal(principal.isOwnerActive(), true);
  assert.deepEqual((await principal.prepareSocket()).auth, identity.auth);
  const socket = await principal.openWebSocket();
  assert.equal(socket.protocols[1], 'ctm-ticket.ticket-3');
  assert.equal(fixture.calls.filter((call) => call.url.pathname === '/api/auth/owner/session').length, 3);
  assert.equal(fixture.calls.filter((call) => call.url.pathname === '/api/auth/ws-ticket').length, 3);
  assert.equal(identity.auth.deviceId, undefined);
});
test('device ready follows successful initial and reconnect ticket mints', async () => {
  const ready = [];
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'ready-device' } },
  });
  const realFetch = fixture.window.fetch;
  fixture.access.configure({
    fetch: async (input, init) => {
      const response = await realFetch(input, init);
      if (new URL(typeof input === 'string' ? input : input.url, fixture.location.origin).pathname === '/api/auth/ws-ticket') {
        ready.push(`mint:${fixture.calls.filter((call) => call.url.pathname === '/api/auth/ws-ticket').length}`);
      }
      return response;
    },
    onDeviceReady: () => ready.push(`ready:${fixture.calls.filter((call) => call.url.pathname === '/api/auth/ws-ticket').length}`),
  });

  assert.deepEqual(await fixture.access.prepareDesktopAccess(), { mode: 'device' });
  assert.deepEqual(ready, ['mint:1', 'ready:1']);
  assert.deepEqual(await fixture.access.prepareReconnect(), { mode: 'device' });
  assert.deepEqual(ready, ['mint:1', 'ready:1', 'mint:2', 'ready:2']);
});
test('failed initial device ticket mint emits no ready callback', async () => {
  const ready = [];
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'failed-ticket-device' } },
    responses: {
      '/api/auth/ws-ticket': {
        ok: false,
        status: 503,
        json: async () => ({ error: 'device_token_lookup_failed' }),
      },
    },
    deps: { onDeviceReady: () => ready.push('ready') },
  });

  await assert.rejects(fixture.access.prepareDesktopAccess(), (error) => error.status === 503);
  assert.deepEqual(ready, []);
});
test('transient device ticket failure uses the device retry hook', async () => {
  const deviceFailures = [];
  const ownerFailures = [];
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'retry-device' } },
    deps: {
      onDeviceRetryableFailure: (failure) => deviceFailures.push(failure),
      onRetryableFailure: (failure) => ownerFailures.push(failure),
    },
  });
  await fixture.access.prepareDesktopAccess();

  assert.deepEqual(fixture.access.handleAuthFailure({ status: 503, code: 'device_token_lookup_failed' }), {
    retry: true,
    terminal: false,
  });
  assert.deepEqual(deviceFailures, [{ code: 'device_token_lookup_failed' }]);
  assert.deepEqual(ownerFailures, []);
});
test('owner access gates preferences and the first socket on session preparation', async () => {
  const fixture = ownerFixture();
  let finishPreparation;
  const realFetch = fixture.window.fetch;
  fixture.access.configure({ fetch: async (input, init = {}) => {
    if (String(input).includes('/api/auth/owner/status')) {
      await new Promise((resolve) => { finishPreparation = resolve; });
    }
    return realFetch(input, init);
  } });
  const order = [];
  const started = fixture.access.start({
    loadPreferences: () => { order.push('preferences'); },
    connect: () => { order.push('socket'); return { readyState: 1 }; },
  });
  await Promise.resolve();
  assert.deepEqual(order, []);
  finishPreparation();
  await started;
  assert.deepEqual(order, ['socket', 'preferences']);
  assert.deepEqual(fixture.calls.map((call) => call.url.pathname), [
    '/api/auth/owner/status', '/api/auth/me', '/api/auth/owner/session', '/api/auth/ws-ticket',
  ]);
});
test('owner fetch strips only the captured stale bearer on same-origin API requests and adds CSRF to writes', async () => {
  const fixture = ownerFixture();
  await fixture.access.prepareDesktopAccess();
  const wrappedFetch = fixture.window.fetch;
  await wrappedFetch('/api/sessions/s/input', { method: 'POST', headers: { 'X-Custom': 'kept', Authorization: 'Bearer old-device-token' }, body: 'input', credentials: 'include', signal: new AbortController().signal });
  await wrappedFetch('/api/sessions', { method: 'GET', headers: { Authorization: 'Bearer old-device-token' } });
  await wrappedFetch('/api/sessions/explicit?token=caller-token', { method: 'GET', headers: { Authorization: 'Bearer caller-token' } });
  await wrappedFetch('https://other.example/api/write?token=old-device-token', { method: 'POST' });
  await wrappedFetch('/api/read', { method: 'GET' });
  const write = fixture.calls.find((call) => call.url.pathname === '/api/sessions/s/input');
  const headers = new Headers(write.init.headers);
  assert.equal(headers.get('x-ctm-csrf'), 'csrf-fixture');
  assert.equal(headers.get('x-custom'), 'kept');
  assert.equal(headers.has('authorization'), false);
  assert.equal(write.init.body, 'input');
  assert.equal(write.init.credentials, 'include');
  assert.ok(write.init.signal);
  const staleGet = fixture.calls.find((call) => call.url.pathname === '/api/sessions' && call.method === 'GET');
  assert.equal(new Headers(staleGet.init.headers).has('authorization'), false);
  assert.equal(new Headers(staleGet.init.headers).has('x-ctm-csrf'), false);
  const explicitGet = fixture.calls.find((call) => call.url.pathname === '/api/sessions/explicit');
  assert.equal(new Headers(explicitGet.init.headers).get('authorization'), 'Bearer caller-token');
  assert.equal(explicitGet.url.searchParams.get('token'), 'caller-token');
  assert.equal(new Headers(fixture.calls.find((call) => call.url.host === 'other.example').init.headers).has('x-ctm-csrf'), false);
  assert.equal(fixture.calls.find((call) => call.url.host === 'other.example').url.searchParams.get('token'), 'old-device-token');
  assert.equal(new Headers(fixture.calls.find((call) => call.url.pathname === '/api/read').init.headers).has('x-ctm-csrf'), false);
});
test('owner fetch strips exact legacy query tokens from GET, POST, and Request inputs', async () => {
  const fixture = ownerFixture();
  await fixture.access.prepareDesktopAccess();
  const wrappedFetch = fixture.window.fetch;
  await wrappedFetch('/api/read?token=old-device-token&cursor=next');
  await wrappedFetch('/api/write?token=old-device-token&keep=yes', { method: 'POST', body: 'url-body' });

  const controller = new AbortController();
  const request = new Request('https://ctm.example.test/api/request-write?token=old-device-token&keep=request', {
    method: 'POST', body: 'request-body', credentials: 'include', cache: 'no-store',
    signal: controller.signal, headers: { 'X-Request-Metadata': 'preserved' },
  });
  await wrappedFetch(request);

  const getCall = fixture.calls.find((call) => call.url.pathname === '/api/read');
  const postCall = fixture.calls.find((call) => call.url.pathname === '/api/write');
  const requestCall = fixture.calls.find((call) => call.url.pathname === '/api/request-write');
  assert.equal(getCall.url.searchParams.has('token'), false);
  assert.equal(getCall.url.searchParams.get('cursor'), 'next');
  assert.equal(postCall.url.searchParams.has('token'), false);
  assert.equal(postCall.url.searchParams.get('keep'), 'yes');
  assert.equal(new Headers(postCall.init.headers).get('x-ctm-csrf'), 'csrf-fixture');
  const forwarded = requestCall.input;
  assert.ok(forwarded instanceof Request);
  assert.equal(new URL(forwarded.url).searchParams.has('token'), false);
  assert.equal(new URL(forwarded.url).searchParams.get('keep'), 'request');
  assert.equal(forwarded.method, 'POST');
  assert.equal(forwarded.credentials, 'include');
  assert.equal(forwarded.cache, 'no-store');
  assert.equal(await forwarded.clone().text(), 'request-body');
  controller.abort();
  assert.equal(forwarded.signal.aborted, true);
  assert.equal(new Headers(requestCall.init.headers).get('x-ctm-csrf'), 'csrf-fixture');
});
test('owner fetch strips an explicitly captured empty legacy query token', async () => {
  const fixture = ownerFixture();
  fixture.access.configure({ legacyToken: '' });
  await fixture.access.prepareDesktopAccess();
  await fixture.window.fetch('/api/read?token=&cursor=next');
  const call = fixture.calls.find((entry) => entry.url.pathname === '/api/read');
  assert.equal(call.url.searchParams.has('token'), false);
  assert.equal(call.url.searchParams.get('cursor'), 'next');
});
test('owner websocket uses a fresh ticket subprotocol and never puts a bearer in the URL', async () => {
  const fixture = ownerFixture();
  await fixture.access.prepareDesktopAccess();
  const first = fixture.access.openWebSocket({ legacyToken: 'old-device-token' });
  assert.equal(first.url, 'wss://ctm.example.test/');
  assert.deepEqual(first.protocols, ['ctm-ws-ticket', 'ctm-ticket.ticket-1']);
  await fixture.access.prepareReconnect();
  const second = fixture.access.openWebSocket({ legacyToken: 'old-device-token' });
  assert.deepEqual(second.protocols, ['ctm-ws-ticket', 'ctm-ticket.ticket-2']);
  assert.equal(second.url.includes('token='), false);
});
test('owner action 403 keeps the principal while an unavailable owner service remains retryable', async () => {
  const fixture = ownerFixture();
  await fixture.access.prepareDesktopAccess();
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 503 }), { retry: true, terminal: false });
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 429 }), { retry: true, terminal: false });
  assert.equal(fixture.access.isOwnerActive(), true);
  assert.equal(fixture.access.isMutationBlocked(), false);
  // An action 403 is a permission refusal, never a sign-out — known or unknown.
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 403 }), { retry: false, terminal: false, denied: true });
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 403, code: 'owner_new_denial' }), { retry: false, terminal: false, denied: true });
  assert.equal(fixture.access.isOwnerActive(), true);
  assert.equal(fixture.access.isMutationBlocked(), false);
});
test('local and device mode keeps the existing bearer websocket constructor', async () => {
  const fixture = ownerFixture();
  fixture.access.configure({ fetch: async (input, init) => {
    const url = new URL(String(input), fixture.location.origin);
    if (url.pathname === '/api/auth/owner/status') return { ok: true, status: 200, json: async () => ({ enabled: false, state: 'unconfigured' }) };
    return fixture.window.fetch(input, init);
  } });
  const prepared = await fixture.access.prepareDesktopAccess();
  assert.equal(prepared.mode, 'legacy');
  const socket = fixture.access.openWebSocket({ legacyToken: 'device-token' });
  assert.equal(socket.url, 'wss://ctm.example.test?token=device-token');
  assert.equal(socket.protocols, undefined);
});
test('unconfigured owner auth preserves local startup but promotes only a verified cookie device', async () => {
  const local = ownerFixture({ responses: {
    '/api/auth/owner/status': { ok: true, status: 200, json: async () => ({ configured: false }) },
    '/api/auth/me': { ok: true, status: 200, json: async () => ({ auth: {
      authenticated: true, isLoopback: false, source: 'loopback', deviceId: null,
    } }) },
  } });
  assert.deepEqual(await local.access.prepareDesktopAccess(), { mode: 'legacy' });
  assert.deepEqual(local.calls.map((call) => call.url.pathname), ['/api/auth/owner/status', '/api/auth/me']);
  assert.equal(local.access.getPrincipalKind(), 'legacy');

  const verifiedDevice = ownerFixture({ responses: {
    '/api/auth/owner/status': { ok: true, status: 200, json: async () => ({ configured: false }) },
    '/api/auth/me': { ok: true, status: 200, json: async () => ({ auth: {
      authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'cookie-device',
    } }) },
  } });
  assert.deepEqual(await verifiedDevice.access.prepareDesktopAccess(), { mode: 'device' });
  assert.equal(verifiedDevice.access.getPrincipalKind(), 'device');
  assert.equal(verifiedDevice.access.isOwnerActive(), false);
  assert.deepEqual(verifiedDevice.calls.map((call) => call.url.pathname), [
    '/api/auth/owner/status', '/api/auth/me', '/api/auth/ws-ticket',
  ]);
  assert.deepEqual(verifiedDevice.calls.map((call) => call.init.credentials), ['same-origin', 'same-origin', 'same-origin']);
  const ticketCall = verifiedDevice.calls.find((call) => call.url.pathname === '/api/auth/ws-ticket');
  assert.equal(new Headers(ticketCall.init.headers).get('content-type'), 'application/json');
  assert.equal(new Headers(ticketCall.init.headers).has('x-ctm-csrf'), false);
  assert.equal(verifiedDevice.access.openWebSocket().url.includes('token='), false);
  assert.equal(verifiedDevice.calls.some((call) => call.url.pathname === '/api/auth/owner/session'), false);
  assert.equal(verifiedDevice.calls.some((call) => call.url.pathname === '/api/auth/owner/activity'), false);
  const unrelatedCredentials = verifiedDevice.access.prepareRequest('/api/action', { credentials: 'omit' });
  assert.equal(unrelatedCredentials.input, '/api/action');
  assert.equal(unrelatedCredentials.init.credentials, 'omit');
  assert.equal(new Headers(unrelatedCredentials.init.headers).has('x-ctm-csrf'), false);
  assert.equal(unrelatedCredentials.ownerHandled, true);

  for (const auth of [
    { authenticated: true, source: 'device-token', deviceId: null },
    { authenticated: true, source: 'device-token', deviceId: '' },
    { authenticated: true, source: 'sync-peer-token', deviceId: 'sync-peer-id' },
    { authenticated: true, source: 'microsoft-owner-session', deviceId: 'cookie-device' },
    { authenticated: false, source: 'device-token', deviceId: 'cookie-device' },
  ]) {
    const nonDevice = ownerFixture({ responses: {
      '/api/auth/owner/status': { ok: true, status: 200, json: async () => ({ configured: false }) },
      '/api/auth/me': { ok: true, status: 200, json: async () => ({ auth }) },
    } });
    assert.deepEqual(await nonDevice.access.prepareDesktopAccess(), { mode: 'legacy' });
    assert.equal(nonDevice.access.getPrincipalKind(), 'legacy');
    assert.deepEqual(nonDevice.calls.map((call) => call.url.pathname), ['/api/auth/owner/status', '/api/auth/me']);
  }

  const explicitFailure = ownerFixture({ responses: {
    '/api/auth/owner/status': { ok: true, status: 200, json: async () => ({ configured: false }) },
    '/api/auth/me': { ok: false, status: 403, json: async () => ({ error: 'device_revoked' }) },
  } });
  await assert.rejects(explicitFailure.access.prepareDesktopAccess(), (error) => error.status === 403);
  // A 403 on the identity read now makes ONE local-proof claim (which this fixture
  // answers with `{ok:true}` and no `claimed`), and with no `onPairingRequired` hook the failure is
  // thrown exactly as before — the identity read and the claim are the only two extras.
  assert.deepEqual(explicitFailure.calls.map((call) => call.url.pathname),
    ['/api/auth/owner/status', '/api/auth/me', '/api/auth/desktop-browser/claim']);
  // A 403 on the identity read is a refusal, not a credential failure — the principal is not
  // latched into sign-out (the prepare still rejects, so nothing is adopted either).
  assert.equal(explicitFailure.access.isMutationBlocked(), false);
  assert.equal(explicitFailure.access.getPrincipalKind(), 'legacy');
});
test('switching owner access to device stops activity tracking and clears the prior ticket before a failed mint', async () => {
  const listeners = new Map();
  const document = {
    visibilityState: 'visible',
    addEventListener: (type, handler) => listeners.set(type, handler),
    removeEventListener: (type) => listeners.delete(type),
  };
  const identity = { auth: { authenticated: true, source: 'microsoft-owner-session' } };
  const fixture = ownerFixture({ document, identity });
  const originalFetch = fixture.window.fetch;
  await fixture.access.prepareDesktopAccess();
  assert.equal(fixture.access.isOwnerActive(), true);
  assert.equal(listeners.size, 3);

  fixture.access.configure({ fetch: async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, fixture.location.origin);
    if (url.pathname === '/api/auth/ws-ticket') {
      return { ok: false, status: 503, json: async () => ({ error: 'device_ticket_unavailable' }) };
    }
    return originalFetch(input, init);
  } });
  identity.auth = { authenticated: true, source: 'device-token', deviceId: 'owner-to-device-fixture' };
  await assert.rejects(fixture.access.prepareDesktopAccess(), (error) => error.status === 503);

  assert.equal(fixture.access.getPrincipalKind(), 'device');
  assert.equal(fixture.access.isOwnerActive(), false);
  assert.equal(listeners.size, 0);
  assert.throws(() => fixture.access.openWebSocket(), (error) => /Device websocket ticket has not been prepared/u.test(error.message));
});
test('switching owner access to verified loopback stops activity and clears owner CSRF and ticket state', async () => {
  const listeners = new Map();
  const document = {
    visibilityState: 'visible',
    addEventListener: (type, handler) => listeners.set(type, handler),
    removeEventListener: (type) => listeners.delete(type),
  };
  const identity = { auth: { authenticated: true, source: 'microsoft-owner-session', ownerGeneration: 3 } };
  const fixture = ownerFixture({ document, identity });
  await fixture.access.prepareDesktopAccess();
  assert.equal(listeners.size, 3);
  assert.equal(fixture.access.getDiagnosticTransport().headers['X-CTM-CSRF'], 'csrf-fixture');

  identity.auth = { authenticated: true, source: 'loopback', isLoopback: true };
  assert.deepEqual(await fixture.access.prepareDesktopAccess(), { mode: 'legacy' });
  assert.equal(fixture.access.getPrincipalKind(), 'legacy');
  assert.equal(fixture.access.isOwnerActive(), false);
  assert.equal(fixture.access.getDiagnosticTransport(), null);
  assert.equal(listeners.size, 0);
  const socket = fixture.access.openWebSocket();
  assert.equal(socket.protocols, undefined);
  assert.match(socket.url, /\?token=old-device-token$/u);
});
test('owner-status or unauthenticated auth-me failures never fall back to a legacy token', async () => {
  const unavailable = ownerFixture({ status: { configured: true } });
  unavailable.access.configure({ fetch: async (input, init) => {
    const url = new URL(String(input), unavailable.location.origin);
    if (url.pathname === '/api/auth/owner/status') return { ok: false, status: 503, json: async () => ({ error: 'owner_auth_unavailable' }) };
    return unavailable.window.fetch(input, init);
  } });
  await assert.rejects(unavailable.access.prepareDesktopAccess(), (error) => error.status === 503);

  const unauthenticated = ownerFixture({ identity: { auth: { authenticated: false, source: 'device-token' } } });
  await assert.rejects(unauthenticated.access.prepareDesktopAccess(), (error) => error.status === 401);

  const authenticatedDevice = ownerFixture({ identity: { auth: { authenticated: true, source: 'device-token' } } });
  assert.equal((await authenticatedDevice.access.prepareDesktopAccess()).mode, 'legacy');
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Desktop pairing: no pool machine has Microsoft owner sign-in configured, so a
// desktop browser holding no credential has no Microsoft path to take. The desktop page opts into
// the pairing flow through a new dependency; with no hook the owner sign-in route is byte-for-byte
// today's behaviour.
// ─────────────────────────────────────────────────────────────────────────────────────────────
const flushAsyncAuth = () => new Promise((resolve) => setImmediate(resolve));
const unconfiguredOwnerStatus = { ok: true, status: 200, json: async () => ({ enabled: false, loginAvailable: false, state: 'unconfigured' }) };
const missingTokenIdentity = { ok: false, status: 401, json: async () => ({ error: 'missing_token' }) };

test('an unconfigured owner status + 401 calls the pairing hook once and never onAuthRequired', async () => {
  const pairing = [];
  const authRequired = [];
  const fixture = ownerFixture({
    responses: { '/api/auth/owner/status': unconfiguredOwnerStatus, '/api/auth/me': missingTokenIdentity },
    deps: {
      onPairingRequired: (payload) => pairing.push(payload),
      onAuthRequired: (payload) => authRequired.push(payload),
    },
  });
  await assert.rejects(fixture.access.prepareDesktopAccess(), (error) => error.status === 401);
  assert.equal(fixture.calls.filter((call) => call.url.pathname === '/api/auth/me').length, 1,
    'the unconfigured branch reads identity once and never re-reads it for verification');
  assert.deepEqual(pairing, [{ code: 'missing_token' }], 'the hook carries the canonical identity code');
  await flushAsyncAuth();
  await flushAsyncAuth();
  assert.deepEqual(authRequired, [], 'the owner sign-in route is not taken when the page pairs instead');
});

test('without the pairing hook the unconfigured 401 keeps today\'s owner sign-in route', async () => {
  const authRequired = [];
  const fixture = ownerFixture({
    responses: { '/api/auth/owner/status': unconfiguredOwnerStatus, '/api/auth/me': missingTokenIdentity },
    deps: { onAuthRequired: (payload) => authRequired.push(payload) },
  });
  await assert.rejects(fixture.access.prepareDesktopAccess(), (error) => error.status === 401);
  await flushAsyncAuth();
  await flushAsyncAuth();
  assert.deepEqual(authRequired, [{ code: 'missing_token' }], 'the absent hook leaves onAuthRequired exactly as before');
});

test('a configured owner status keeps the Microsoft sign-in route and never pairs', async () => {
  const pairing = [];
  const authRequired = [];
  const fixture = ownerFixture({
    status: { configured: true },
    responses: { '/api/auth/me': missingTokenIdentity },
    deps: {
      onPairingRequired: (payload) => pairing.push(payload),
      onAuthRequired: (payload) => authRequired.push(payload),
    },
  });
  await assert.rejects(fixture.access.prepareDesktopAccess(), (error) => error.status === 401);
  await flushAsyncAuth();
  await flushAsyncAuth();
  assert.deepEqual(pairing, [], 'an unconfigured-only hook never fires for a configured host');
  assert.deepEqual(authRequired, [{ code: 'missing_token' }], 'the configured route is unchanged');
});

test('the desktop page passes onPairingRequired and claims the local proof instead of a banner', () => {
  const desktop = fs.readFileSync(path.join(CTM_ROOT, 'public', 'index.html'), 'utf8');
  assert.match(desktop, /onPairingRequired:\s*\(\)\s*=>\s*\{[\s\S]*?_showDesktopPairingRequired\(\);/,
    'configure() passes an onPairingRequired dep');
  assert.match(desktop, /function _showDesktopPairingRequired\(\)\s*\{/,
    'the pairing handler exists beside _showDesktopOwnerAuthRequired');
  const start = desktop.indexOf('function _showDesktopPairingRequired()');
  const body = desktop.slice(start, desktop.indexOf('\n}', start));
  assert.match(body, /CtmDesktopAuthGate\?\._setUnpaired\?\.\(true\)/, 'keeps the quiet unpaired state');
  assert.match(body, /claimLocalBrowser/, 'claims the local proof');
  assert.match(body, /retryRootPrivatePreparation/, 're-runs the desktop bootstrap on a claimed proof');
  assert.ok(!body.includes('_fillDesktopAuthRequired'), 'draws NO banner');
  assert.ok(!body.includes('Pair this browser'), 'no pairing text');
  assert.ok(!body.includes('/pair-browser.html'), 'no pairing link');
  // The shared banner setter still serves the owner/device banners, so its wiring stays.
  assert.match(desktop, /function _fillDesktopAuthRequired\(text, linkText, href, onclick = null\)\s*\{/,
    'one shared banner setter replaces the repeated lookups');
  assert.match(desktop, /link\.textContent = linkText;/);
  assert.match(desktop, /link\.onclick = onclick;/);
  assert.match(desktop, /link\.href = href;/);
  assert.match(desktop, /banner\.style\.display = 'flex';/);
  assert.ok(!/link\.onclick = null;/.test(desktop), 'no renderer still sets onclick to null inline');
});
test('owner-status 503 falls back only after loopback or verified-device auth-me success', async () => {
  const statusUnavailable = { ok: false, status: 503, json: async () => ({ error: 'owner_auth_unavailable' }) };
  const loopback = ownerFixture({ responses: {
    '/api/auth/owner/status': statusUnavailable,
    '/api/auth/me': { ok: true, status: 200, json: async () => ({ auth: {
      authenticated: true, isLoopback: true, deviceId: 'loopback', source: 'loopback',
    } }) },
  } });
  assert.deepEqual(await loopback.access.prepareDesktopAccess(), { mode: 'legacy' });
  assert.deepEqual(loopback.calls.map((call) => call.url.pathname), ['/api/auth/owner/status', '/api/auth/me']);

  const verifiedDevice = ownerFixture({ responses: {
    '/api/auth/owner/status': statusUnavailable,
    '/api/auth/me': { ok: true, status: 200, json: async () => ({ auth: {
      authenticated: true, isLoopback: false, deviceId: 'verified-device', source: 'device-token',
    } }) },
  } });
  assert.deepEqual(await verifiedDevice.access.prepareDesktopAccess(), { mode: 'device' });
  assert.deepEqual(verifiedDevice.calls.map((call) => call.url.pathname), [
    '/api/auth/owner/status', '/api/auth/me', '/api/auth/ws-ticket',
  ]);
  assert.equal(verifiedDevice.access.getPrincipalKind(), 'device');
  assert.equal(verifiedDevice.access.isOwnerActive(), false);

  const invalidOwnerCookie = ownerFixture({ responses: {
    '/api/auth/owner/status': statusUnavailable,
    '/api/auth/me': { ok: false, status: 401, json: async () => ({ error: 'unauthorized' }) },
  } });
  await assert.rejects(invalidOwnerCookie.access.prepareDesktopAccess(), (error) => error.status === 401);
  await invalidOwnerCookie.access.verifyIdentity();
  assert.deepEqual([...new Set(invalidOwnerCookie.calls.map((call) => call.url.pathname))],
    ['/api/auth/owner/status', '/api/auth/me']);
  assert.equal(invalidOwnerCookie.access.isMutationBlocked(), true);

  const unavailableAuthMe = ownerFixture({ responses: {
    '/api/auth/owner/status': statusUnavailable,
    '/api/auth/me': { ok: false, status: 503, json: async () => ({ error: 'auth_unavailable' }) },
  } });
  await assert.rejects(unavailableAuthMe.access.prepareDesktopAccess(), (error) => error.status === 503);
  assert.deepEqual(unavailableAuthMe.calls.map((call) => call.url.pathname), ['/api/auth/owner/status', '/api/auth/me']);

  const unverifiedIdentity = ownerFixture({ responses: {
    '/api/auth/owner/status': statusUnavailable,
    '/api/auth/me': { ok: true, status: 200, json: async () => ({ auth: {
      authenticated: true, isLoopback: false, source: 'device-token',
    } }) },
  } });
  unverifiedIdentity.location.hostname = 'localhost';
  await assert.rejects(unverifiedIdentity.access.prepareDesktopAccess(), (error) => error.status === 503);
  assert.deepEqual(unverifiedIdentity.calls.map((call) => call.url.pathname), ['/api/auth/owner/status', '/api/auth/me']);
});
test('device mode uses a fresh ticket for each reconnect and consumes each ticket once', async () => {
  let issuedTickets = 0;
  const fixture = ownerFixture({ responses: {
    '/api/auth/owner/status': { ok: true, status: 200, json: async () => ({ configured: true }) },
    '/api/auth/me': { ok: true, status: 200, json: async () => ({ auth: {
      authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'configured-device',
    } }) },
    '/api/auth/ws-ticket': { ok: true, status: 200, json: async () => ({ ticket: `device-ticket-${++issuedTickets}` }) },
  } });
  const ticketNumbers = [];
  const recordedTickets = [];
  const originalFetch = fixture.window.fetch;
  fixture.access.configure({ fetch: async (input, init = {}) => {
    const response = await originalFetch(input, init);
    const url = new URL(String(input), fixture.location.origin);
    if (url.pathname === '/api/auth/ws-ticket') ticketNumbers.push(`device-ticket-${ticketNumbers.length + 1}`);
    return response;
  } });
  assert.deepEqual(ticketNumbers, []);
  assert.deepEqual(await fixture.access.prepareDesktopAccess(), { mode: 'device' });
  const firstSocket = fixture.access.openWebSocket();
  assert.equal(firstSocket.url, 'wss://ctm.example.test/');
  recordedTickets.push(firstSocket.protocols[1]);
  assert.throws(() => fixture.access.openWebSocket(), (error) => error instanceof Error);
  assert.deepEqual(await fixture.access.prepareReconnect(), { mode: 'device' });
  const secondSocket = fixture.access.openWebSocket();
  assert.equal(secondSocket.url, 'wss://ctm.example.test/');
  recordedTickets.push(secondSocket.protocols[1]);
  assert.throws(() => fixture.access.openWebSocket(), (error) => error instanceof Error);
  assert.deepEqual(recordedTickets, ['ctm-ticket.device-ticket-1', 'ctm-ticket.device-ticket-2']);
  assert.notEqual(firstSocket.protocols[1], secondSocket.protocols[1]);
  assert.deepEqual(ticketNumbers, ['device-ticket-1', 'device-ticket-2']);
  assert.equal(fixture.calls.filter((call) => call.url.pathname === '/api/auth/ws-ticket').length, 2);
  for (const call of fixture.calls.filter((call) => call.url.pathname === '/api/auth/ws-ticket')) {
    assert.equal(call.init.method, 'POST');
    assert.equal(call.init.credentials, 'same-origin');
    assert.equal(new Headers(call.init.headers).get('content-type'), 'application/json');
    assert.equal(new Headers(call.init.headers).has('x-ctm-csrf'), false);
  }
});
test('device fetch wrapper treats actual authorization policy denials as per-action', async () => {
  const policyResponses = {};
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: 'policy-device' } },
    responses: policyResponses,
  });
  await fixture.access.prepareDesktopAccess();
  const initialSocket = fixture.access.openWebSocket();
  assert.equal(initialSocket.protocols[0], 'ctm-ws-ticket');

  const readOnlyDevice = {
    authenticated: true,
    source: 'device-token',
    deviceId: 'policy-device',
    isLoopback: false,
    scopes: ['read'],
  };
  const denials = [
    {
      method: 'POST',
      pathname: '/api/sessions/s/image-drafts',
      auth: readOnlyDevice,
      options: {},
      code: 'insufficient_scope',
    },
    {
      method: 'GET',
      pathname: '/api/auth/rules',
      auth: readOnlyDevice,
      options: {},
      code: 'loopback_only',
    },
    {
      method: 'POST',
      pathname: '/api/setup/golive/step',
      auth: { ...readOnlyDevice, scopes: ['admin'] },
      options: { zeroWebauthnCredentials: true, isLocalOrTailnet: false },
      code: 'bootstrap_local_required',
    },
  ];

  let priorTicket = initialSocket.protocols[1];
  for (const denial of denials) {
    const rule = getHttpAuthRule(denial.method, denial.pathname);
    assert.ok(rule, `${denial.method} ${denial.pathname} has an auth rule`);
    const decision = authorize(denial.auth, rule, denial.options);
    assert.deepEqual(decision, { ok: false, status: 403, code: denial.code });

    const payload = { error: decision.code };
    let cloned = false;
    policyResponses[denial.pathname] = {
      ok: false,
      status: decision.status,
      json: async () => payload,
      clone() {
        cloned = true;
        return { json: async () => payload };
      },
    };
    const response = await fixture.window.fetch(denial.pathname, {
      method: denial.method,
      ...(denial.method === 'POST' ? { body: '{}' } : {}),
    });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: denial.code });
    assert.equal(cloned, true);
    assert.equal(fixture.access.getPrincipalKind(), 'device');
    assert.equal(fixture.access.isMutationBlocked(), false, denial.code);

    const independentRead = await fixture.window.fetch('/api/auth/me');
    assert.equal(independentRead.status, 200);
    assert.deepEqual(await fixture.access.prepareReconnect(), { mode: 'device' });
    const socket = fixture.access.openWebSocket();
    assert.equal(socket.url, 'wss://ctm.example.test/');
    assert.equal(socket.protocols[0], 'ctm-ws-ticket');
    assert.notEqual(socket.protocols[1], priorTicket);
    priorTicket = socket.protocols[1];
  }
});
test('device fetch wrapper keeps auth_rule_missing action-local', async () => {
  const device = {
    authenticated: true,
    source: 'device-token',
    deviceId: 'unregistered-rule-device',
    scopes: ['read'],
  };
  const decision = authorize(device, getHttpAuthRule('GET', '/api/not-registered'));
  assert.deepEqual(decision, { ok: false, status: 403, code: 'auth_rule_missing' });

  const policyResponses = {};
  const fixture = ownerFixture({
    identity: { auth: { authenticated: true, source: 'device-token', deviceId: device.deviceId } },
    responses: policyResponses,
  });
  await fixture.access.prepareDesktopAccess();
  const initialSocket = fixture.access.openWebSocket();
  const payload = { error: decision.code };
  let cloned = false;
  policyResponses['/api/not-registered'] = {
    ok: false,
    status: decision.status,
    json: async () => payload,
    clone() {
      cloned = true;
      return { json: async () => payload };
    },
  };

  const response = await fixture.window.fetch('/api/not-registered');
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'auth_rule_missing' });
  assert.equal(cloned, true);
  assert.equal(fixture.access.getPrincipalKind(), 'device');
  assert.equal(fixture.access.isMutationBlocked(), false);

  const independentRead = await fixture.window.fetch('/api/auth/me');
  assert.equal(independentRead.status, 200);
  assert.deepEqual(await fixture.access.prepareReconnect(), { mode: 'device' });
  const reconnectedSocket = fixture.access.openWebSocket();
  assert.equal(reconnectedSocket.url, 'wss://ctm.example.test/');
  assert.equal(reconnectedSocket.protocols[0], 'ctm-ws-ticket');
  assert.notEqual(reconnectedSocket.protocols[1], initialSocket.protocols[1]);
});
test('device request preparation preserves unrelated credentials and Request body and signal', async () => {
  const fixture = ownerFixture({ responses: {
    '/api/auth/owner/status': { ok: true, status: 200, json: async () => ({ configured: true }) },
    '/api/auth/me': { ok: true, status: 200, json: async () => ({ auth: {
      authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'request-device',
    } }) },
  } });
  await fixture.access.prepareDesktopAccess();
  const controller = new AbortController();
  const input = new Request('https://ctm.example.test/api/mutate?token=old-device-token&cursor=next', {
    method: 'POST', body: 'request-body', credentials: 'include', cache: 'no-store', signal: controller.signal,
    headers: { Authorization: 'Bearer old-device-token', 'X-Keep': 'request' },
  });
  const prepared = fixture.access.prepareRequest(input);
  assert.equal(prepared.ownerHandled, true);
  const forwarded = prepared.input;
  assert.ok(forwarded instanceof Request);
  assert.equal(new URL(forwarded.url).searchParams.has('token'), false);
  assert.equal(new URL(forwarded.url).searchParams.get('cursor'), 'next');
  assert.equal(forwarded.method, 'POST');
  assert.equal(forwarded.credentials, 'include');
  assert.equal(forwarded.cache, 'no-store');
  assert.equal(await forwarded.clone().text(), 'request-body');
  assert.equal(new Headers(prepared.init.headers).get('authorization'), null);
  assert.equal(new Headers(prepared.init.headers).get('x-keep'), 'request');
  controller.abort();
  assert.equal(forwarded.signal.aborted, true);

  const offOrigin = fixture.access.prepareRequest('https://foreign.example.test/api?token=old-device-token');
  assert.equal(offOrigin.ownerHandled, false);
  assert.equal(offOrigin.input, 'https://foreign.example.test/api?token=old-device-token');
});
test('owner activity network failures are reported through the dependency hook', async () => {
  const listeners = new Map();
  const document = {
    visibilityState: 'visible',
    addEventListener: (type, handler) => listeners.set(type, handler),
    removeEventListener: (type) => listeners.delete(type),
  };
  let report;
  const reported = new Promise((resolve) => { report = resolve; });
  const fixture = ownerFixture({ activityError: true, document, deps: { onRequestError: report } });
  await fixture.access.prepareDesktopAccess();
  listeners.get('keydown')({ isTrusted: true });
  const error = await reported;
  assert.equal(error.context, 'activity');
  assert.equal(error.status, 0);
});
test('owner activity denial blocks later unsafe requests and reconnects', async () => {
  const listeners = new Map();
  const document = {
    visibilityState: 'visible',
    addEventListener: (type, handler) => listeners.set(type, handler),
    removeEventListener: (type) => listeners.delete(type),
  };
  let requireSignIn;
  const signInRequired = new Promise((resolve) => { requireSignIn = resolve; });
  const responses = {};
  const fixture = ownerFixture({
    document,
    responses,
    activityResponse: { ok: false, status: 401, json: async () => ({ error: 'owner_session_expired' }) },
    deps: { onAuthRequired: ({ code }) => requireSignIn(code) },
  });
  await fixture.access.prepareDesktopAccess();
  // The activity 401 is verified by ONE raw read; the owner session really is gone here.
  responses['/api/auth/me'] = { ok: false, status: 401, json: async () => ({ error: 'unauthorized', auth_error: 'owner_session_expired' }) };
  listeners.get('keydown')({ isTrusted: true });
  assert.equal(await signInRequired, 'owner_session_expired');
  assert.equal(fixture.access.isMutationBlocked(), true);
  const before = fixture.calls.length;
  await assert.rejects(fixture.window.fetch('/api/sessions/s/input', { method: 'POST', body: 'draft' }), (error) => error.status === 403);
  assert.equal(fixture.calls.length, before);
  assert.deepEqual(await fixture.access.prepareReconnect(), { retry: false, mode: 'owner' });
  assert.throws(() => fixture.access.openWebSocket(), (error) => error.status === 403);
});
test('owner action 403 preserves the principal and later valid actions, known or unknown', async () => {
  const denied = { ok: false, status: 403, json: async () => ({ error: 'owner_action_denied' }), clone() { return { json: async () => ({ error: 'owner_action_denied' }) }; } };
  const allowedAfter = ownerFixture({ responses: { '/api/human-action': denied } });
  await allowedAfter.access.prepareDesktopAccess();
  const deniedResponse = await allowedAfter.window.fetch('/api/human-action', { method: 'POST', body: '{}' });
  assert.equal((await deniedResponse.json()).error, 'owner_action_denied');
  assert.equal(allowedAfter.access.isMutationBlocked(), false);
  await allowedAfter.window.fetch('/api/another-valid-action', { method: 'POST', body: '{}' });
  assert.equal(allowedAfter.calls.some((call) => call.url.pathname === '/api/another-valid-action'), true);

  const unknown = ownerFixture({ responses: {
    '/api/unknown-denial': { ok: false, status: 403, json: async () => ({ error: 'owner_new_denial' }), clone() { return { json: async () => ({ error: 'owner_new_denial' }) }; } },
  } });
  await unknown.access.prepareDesktopAccess();
  await unknown.window.fetch('/api/unknown-denial', { method: 'POST', body: '{}' });
  assert.equal(unknown.access.isMutationBlocked(), false);
  await unknown.window.fetch('/api/another-valid-action', { method: 'POST', body: '{}' });
  assert.equal(unknown.calls.some((call) => call.url.pathname === '/api/another-valid-action'), true);
  assert.equal(unknown.access.isOwnerActive(), true);
});
test('logout retains owner state on 503 and clears it only after HTTP 204', async () => {
  const logoutErrors = [];
  const navigations = [];
  const fixture = ownerFixture({
    logoutResponse: { ok: false, status: 503, json: async () => ({ error: 'owner_auth_unavailable' }) },
    deps: { onLogoutError: (error) => logoutErrors.push(error) },
  });
  fixture.location.assign = (target) => navigations.push(target);
  await fixture.access.prepareDesktopAccess();
  assert.equal(await fixture.access.logout(), false);
  assert.equal(fixture.access.isOwnerActive(), true);
  assert.equal(fixture.access.isMutationBlocked(), false);
  assert.deepEqual(navigations, []);
  assert.equal(logoutErrors[0].code, 'owner_auth_unavailable');

  const baseFetch = fixture.window.fetch;
  fixture.access.configure({ fetch: async (input, init) => {
    if (new URL(String(input), fixture.location.origin).pathname === '/api/auth/microsoft/logout') {
      return { ok: true, status: 204 };
    }
    return baseFetch(input, init);
  } });
  assert.equal(await fixture.access.logout(), true);
  assert.equal(fixture.access.isOwnerActive(), false);
  assert.equal(fixture.access.isMutationBlocked(), true);
  assert.equal(navigations.length, 1);
});
test('reconnect coordinator owns one retry loop and awaits preparation before synchronous connect', async () => {
  const order = [];
  let prepare;
  let connectCount = 0;
  const timers = [];
  const coordinator = createReconnectCoordinator({
    prepareReconnect: () => { order.push('prepare'); return new Promise((resolve) => { prepare = resolve; }); },
    connect: () => { order.push('connect'); connectCount += 1; return { readyState: 0 }; },
    isReady: () => false,
    isClosed: () => false,
    transitionDeadline: () => ({ retryDelayMs: 25 }),
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
    clearTimeout: () => {},
    now: () => 0,
  });
  coordinator.start({ retryDelayMs: 0 });
  coordinator.start({ retryDelayMs: 0 });
  assert.equal(timers.length, 1);
  timers.shift().fn();
  await Promise.resolve();
  assert.deepEqual(order, ['prepare']);
  prepare();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(order, ['prepare', 'connect']);
  assert.equal(connectCount, 1);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The ONE pure auth vocabulary, the bounded local recovery
// trace, and the load-order wiring that puts both in front of their consumers.
// ─────────────────────────────────────────────────────────────────────────────────────────────
const CTM_ROOT = path.join(__dirname, '..');
const TRACE_KEY = 'ctm.authRecoveryTrace.v1';
// The JWT-shaped canaries are built at run time, so the source holds no token-shaped literal for
// the privacy scan to flag; the strings the tests feed the redactor are byte-identical.
const b64url = (text) => Buffer.from(text).toString('base64url');
const JWT_HEADER = b64url(JSON.stringify({ alg: 'HS256' }));
const jwtOf = (sub, sig) => [JWT_HEADER, b64url(JSON.stringify({ sub })), b64url(sig)].join('.');
const TRACE_CANARY_PARTS = [
  'ctm-secret-token-9f3a', 'evil.example', 'secret=abc', 'ctm_token=deadbeef',
  // A bare base64url JSON header and a full JWT: both are bearer credentials, never labels.
  JWT_HEADER, jwtOf('canary', 'signature'),
];
const TRACE_CANARY_URL = 'https://ctm.example.test/m/claim?secret=abc';
const TRACE_CANARY_BEARER = `Bearer ${JWT_HEADER}`;
const TRACE_CANARY_ERROR = 'Error: device token revoked for ctm_token=deadbeef';
const TRACE_CANARY_JWTS = [
  JWT_HEADER,
  jwtOf('canary', 'signature'),
];
const TRACE_ASSET_SHA = '3c3047b9e269def0a6f3459cb0744bf7849f12a2';

function memStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  const counts = { writes: 0, removes: 0 };
  return {
    map,
    counts,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { counts.writes += 1; map.set(key, String(value)); },
    removeItem: (key) => { counts.removes += 1; map.delete(key); },
  };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test('normalizeAuthCode returns only a canonical known code, and maps the documented aliases', () => {
  const expected = new Map([
    ['missing_token', 'missing_token'], ['missing-token', 'missing_token'],
    ['unauthorized', 'missing_token'], ['auth_required', 'missing_token'],
    ['invalid_token', 'invalid_token'], ['invalid-token', 'invalid_token'],
    ['token_revoked', 'token_revoked'], ['token_expired', 'token_expired'],
    ['legacy_remote_disabled', 'legacy_remote_disabled'], ['legacy-remote-disabled', 'legacy_remote_disabled'],
    ['device_token_revoked', 'token_revoked'], ['device_token_expired', 'token_expired'],
    ['device_token_not_found', 'invalid_token'],
    ['scope_required', 'scope_required'],
    ['passkey_required', 'passkey_required'], ['admin_required', 'admin_required'],
    ['insufficient_scope', 'insufficient_scope'], ['loopback_only', 'loopback_only'],
    ['bootstrap_local_required', 'bootstrap_local_required'], ['auth_rule_missing', 'auth_rule_missing'],
    ['owner_action_denied', 'owner_action_denied'], ['owner_scope_required', 'owner_scope_required'],
    ['owner_session_expired', 'owner_session_expired'], ['owner_session_invalid', 'owner_session_invalid'],
    ['owner_session_revoked', 'owner_session_revoked'], ['owner_wrong_account', 'owner_wrong_account'],
    ['owner_auth_wrong_account', 'owner_auth_wrong_account'], ['owner_denied', 'owner_denied'],
    ['owner_not_configured', 'owner_not_configured'], ['owner_login_cancelled', 'owner_login_cancelled'],
    ['owner_auth_cancelled', 'owner_auth_cancelled'], ['signed_out', 'signed_out'],
    ['owner_auth_required', 'owner_auth_required'],
    ['device_token_lookup_failed', 'device_token_lookup_failed'],
    ['auth_unavailable', 'auth_unavailable'], ['owner_auth_unavailable', 'owner_auth_unavailable'],
    ['owner_unavailable', 'owner_unavailable'],
  ]);
  for (const [input, canonical] of expected) {
    assert.equal(normalizeAuthCode(input), canonical, `${input} normalizes to ${canonical}`);
    assert.equal(normalizeAuthCode(`  ${input}  `), canonical, `${input} tolerates surrounding whitespace`);
  }
  // "A human-readable close reason is not an auth enum" — and nothing unknown is one either.
  // `step_up_required` is no longer a force-known code (the passkey step-up ceremony was
  // removed), so it joins the unknown set rather than the map.
  for (const input of ['Device token revoked', 'device token revoked', 'Owner session expired',
    'step_up_required', 'not_a_code', 'token_invalid', '/api/auth/me', 'token=deadbeef', 'Bearer abc', '',
    '   ', null, undefined, 7, {}, []]) {
    assert.equal(normalizeAuthCode(input), '', `${JSON.stringify(input)} is not an auth code`);
  }
});

test('classifyIdentityResponse separates authenticated, missing, terminal, denied and retry', () => {
  for (const source of ['device-token', 'microsoft-owner-session']) {
    assert.deepEqual(classifyIdentityResponse({ status: 200, payload: { auth: { authenticated: true, source } } }),
      { kind: 'authenticated', code: '' }, `${source} is authenticated`);
  }
  // A 401 whose body is CTM JSON with a missing-credential reason.
  for (const code of ['missing_token', 'missing-token', 'unauthorized', 'auth_required']) {
    assert.deepEqual(classifyIdentityResponse({ status: 401, payload: { error: 'unauthorized', auth_error: code } }),
      { kind: 'missing', code: 'missing_token' }, `${code} is missing`);
  }
  // Defensive support only: production refuses an unauthenticated /api/auth/me with a 401 before the
  // handler runs (lib/auth-rules.js:1089), so the 200-with-authenticated-false shape below is not an
  // observed production answer — it is classified the same way when it does appear.
  assert.deepEqual(classifyIdentityResponse({ status: 200, payload: { auth: { authenticated: false, source: 'missing-token' } } }),
    { kind: 'missing', code: 'missing_token' });
  assert.deepEqual(classifyIdentityResponse({ status: 200, payload: { auth: { authenticated: false, source: 'invalid-token' } } }),
    { kind: 'terminal', code: 'invalid_token' });
  // A definitive refusal of this credential.
  const terminal = new Map([
    ['invalid_token', 'invalid_token'], ['token_revoked', 'token_revoked'],
    ['token_expired', 'token_expired'], ['legacy_remote_disabled', 'legacy_remote_disabled'],
    ['device_token_revoked', 'token_revoked'], ['device_token_expired', 'token_expired'],
    ['device_token_not_found', 'invalid_token'],
    // Owner terminal codes stay owner-routed: a phone is never sent to device pairing for these.
    ['owner_session_expired', 'owner_session_expired'], ['owner_session_invalid', 'owner_session_invalid'],
    ['owner_session_revoked', 'owner_session_revoked'], ['owner_wrong_account', 'owner_wrong_account'],
    ['owner_denied', 'owner_denied'], ['owner_not_configured', 'owner_not_configured'],
    ['signed_out', 'signed_out'],
    // The owner runtime's own 401 for "not a verified owner" (lib/microsoft-owner-runtime.js:561,563,
    // lib/owner-policy.js:49): terminal and owner-routed, never device pairing.
    ['owner_auth_required', 'owner_auth_required'],
  ]);
  for (const [code, canonical] of terminal) {
    assert.deepEqual(classifyIdentityResponse({ status: 401, payload: { auth_error: code } }),
      { kind: 'terminal', code: canonical }, `${code} is terminal`);
  }
  // A permission refusal preserves the credential and never auto-pairs.
  for (const code of ['scope_required', 'passkey_required', 'admin_required',
    'insufficient_scope', 'loopback_only', 'bootstrap_local_required', 'auth_rule_missing',
    'owner_action_denied', 'owner_scope_required',
    // Known permanent 403 codes: `origin_not_allowed` (server/parts/11-authorize-ws.js:424) and the
    // owner runtime's own 403 set (lib/microsoft-owner-runtime.js:66-73, :684). owner_wrong_account's
    // 401 stays terminal (codeVerdict) — its known 403 is a denial, pinned below.
    'origin_not_allowed', 'owner_csrf_invalid', 'owner_host_not_allowed',
    'owner_origin_not_allowed', 'owner_wrong_account']) {
    assert.deepEqual(classifyIdentityResponse({ status: 403, payload: { auth_error: code } }),
      { kind: 'denied', code }, `${code} is denied, not a sign-out`);
  }
  // `step_up_required` retired: it is no longer a known denial, so an unknown 403 carrying it
  // stays retry (never a sign-out, never an invented refusal).
  assert.deepEqual(classifyIdentityResponse({ status: 403, payload: { auth_error: 'step_up_required' } }),
    { kind: 'retry', code: 'auth_unavailable' });
  assert.deepEqual(classifyIdentityResponse({ status: 401, payload: { auth_error: 'owner_wrong_account' } }),
    { kind: 'terminal', code: 'owner_wrong_account' }, 'owner_wrong_account 401 stays terminal');
  assert.deepEqual(classifyIdentityResponse({ status: 403, payload: { error: 'forbidden' } }),
    { kind: 'denied', code: 'forbidden' });
  // The policy approves exactly ONE identity 403 outcome: a KNOWN permission refusal. An unknown code — or
  // no JSON body at all — is retry, never an invented refusal and never a sign-out.
  assert.deepEqual(classifyIdentityResponse({ status: 403, payload: { error: 'unknown_refusal' } }),
    { kind: 'retry', code: 'auth_unavailable' });
  for (const payload of [null, undefined, '<html><body>403 Forbidden</body></html>', '403', 403]) {
    assert.deepEqual(classifyIdentityResponse({ status: 403, payload }), { kind: 'retry', code: 'auth_unavailable' },
      'an HTML/non-JSON 403 stays retry');
  }
  // A 403 is a permission status: it never reports the credential as missing/terminal either.
  for (const code of ['token_revoked', 'missing_token', 'owner_session_expired']) {
    assert.equal(classifyIdentityResponse({ status: 403, payload: { auth_error: code } }).kind, 'retry',
      `403 ${code} is not a credential verdict`);
  }
});

test('transport, 429/5xx and unreadable identity answers stay retry and never authenticate', () => {
  const misleading = { payload: { auth_error: 'token_revoked', auth: { authenticated: true, source: 'device-token' } } };
  for (const status of [0, 429, 500, 502, 503, 504]) {
    const verdict = classifyIdentityResponse({ status, ...misleading });
    assert.equal(verdict.kind, 'retry', `${status} with a misleading terminal payload is retry`);
    assert.notEqual(verdict.kind, 'authenticated', `${status} never authenticates`);
  }
  // An HTML (or otherwise non-JSON) 401 body remains retry.
  for (const payload of [null, undefined, '<html><body>401 Unauthorized</body></html>', '401', 401]) {
    assert.deepEqual(classifyIdentityResponse({ status: 401, payload }), { kind: 'retry', code: 'auth_unavailable' });
  }
  // Malformed identity objects fail closed instead of guessing.
  assert.equal(classifyIdentityResponse({ status: 200, payload: { ok: true } }).kind, 'retry');
  assert.equal(classifyIdentityResponse({ status: 200, payload: { auth: 'yes' } }).kind, 'retry');
  assert.equal(classifyIdentityResponse({ status: 200, payload: { auth: { authenticated: 'true', source: 'device-token' } } }).kind, 'retry');
  assert.equal(classifyIdentityResponse({ status: 200, payload: { auth: { authenticated: false } } }).kind, 'retry');
  assert.equal(classifyIdentityResponse({ status: 200, payload: { auth: { authenticated: true, source: 'unknown-source' } } }).kind, 'retry');
  assert.equal(classifyIdentityResponse({ status: 200, payload: { auth: { authenticated: true, source: 'device-token', extra: 1 } } }).kind, 'authenticated');
  // An unrecognized status is never a sign-out either.
  assert.equal(classifyIdentityResponse({ status: 418, payload: { auth_error: 'token_revoked' } }).kind, 'retry');
  assert.deepEqual(classifyIdentityResponse(), { kind: 'retry', code: 'auth_unavailable' });
});

test('classifyAuthSignal verifies identity for both WS codes and can never erase a credential', () => {
  assert.deepEqual(classifyAuthSignal({ socketCode: 4001 }), { kind: 'verify', code: '' });
  assert.deepEqual(classifyAuthSignal({ socketCode: 4004 }), { kind: 'verify', code: '' });
  // The server's close reason is human text, the payload code is the enum.
  assert.deepEqual(classifyAuthSignal({ socketCode: 4004, code: 'Device token revoked' }), { kind: 'verify', code: '' });
  assert.deepEqual(classifyAuthSignal({ socketCode: 4004, code: 'device_token_revoked' }), { kind: 'verify', code: 'token_revoked' });
  assert.deepEqual(classifyAuthSignal({ status: 401 }), { kind: 'verify', code: '' });
  assert.deepEqual(classifyAuthSignal({ status: 401, code: 'token_expired' }), { kind: 'verify', code: 'token_expired' });
  // Action permission refusals are denied, never a sign-out and never a principal mutation.
  for (const code of ['scope_required', 'passkey_required', 'admin_required',
    'insufficient_scope', 'loopback_only', 'bootstrap_local_required', 'auth_rule_missing']) {
    assert.deepEqual(classifyAuthSignal({ status: 403, code }), { kind: 'denied', code });
  }
  // `step_up_required` retired: no longer a known code, so a 403 carrying it stays denied but
  // reports no code — exactly like any other unknown refusal.
  assert.deepEqual(classifyAuthSignal({ status: 403, code: 'step_up_required' }), { kind: 'denied', code: '' });
  assert.deepEqual(classifyAuthSignal({ status: 403, code: 'weird_refusal' }), { kind: 'denied', code: '' });
  // Transport/edge states retry through the existing policy — even with a terminal-looking code.
  for (const status of [0, 429, 500, 503]) {
    assert.equal(classifyAuthSignal({ status, code: 'token_revoked' }).kind, 'retry', `${status} retries`);
  }
  assert.deepEqual(classifyAuthSignal(), { kind: 'retry', code: 'auth_unavailable' });
  assert.deepEqual(classifyAuthSignal({ status: 204 }), { kind: 'none', code: '' });
  assert.deepEqual(classifyAuthSignal({ status: 404, code: 'session_not_found' }), { kind: 'none', code: '' });
  for (const input of [{ socketCode: 4004 }, { status: 401 }, { status: 0 }, { status: 403 }, {},
    { status: 503, code: 'token_expired' }, { status: 401, code: 'missing-token' }]) {
    assert.ok(['verify', 'retry', 'denied', 'none'].includes(classifyAuthSignal(input).kind),
      'the signal vocabulary has no missing/terminal verdict');
  }
});

// ---------------------------------------------------------------------------------------------
// The self-diagnosing local 401/403, client side. A local proxy/Origin refusal
// carries the refusal notice (`hint`, the Origin value CLASS and a one-line `message`) on the JSON
// body; the shared policy carries it onto the verdict UNCHANGED so the surface that already prints a
// sentence for that failure can prefer the server's. `kind`/`code` never move, and a body with no
// hint leaves the verdict exactly the shape the tests above pin.
// ---------------------------------------------------------------------------------------------
test('classifyIdentityResponse carries a refusal notice through, and never invents one', () => {
  const originNotice = {
    hint: 'origin_invalid',
    origin: 'null',
    message: 'The browser sent an invalid Origin header (null). Open CTM directly rather than through a proxy or sandboxed page.',
  };
  assert.deepEqual(
    classifyIdentityResponse({ status: 403, payload: { error: 'origin_not_allowed', ...originNotice } }),
    { kind: 'denied', code: 'origin_not_allowed', ...originNotice });
  const proxyNotice = {
    hint: 'proxy_forwarding_headers',
    message: "This request reached CTM through a proxy. Add localhost and 127.0.0.1 to your proxy client's bypass list.",
  };
  assert.deepEqual(
    classifyIdentityResponse({ status: 403, payload: { error: 'loopback_only', ...proxyNotice } }),
    { kind: 'denied', code: 'loopback_only', ...proxyNotice });
  // The notice never promotes an UNKNOWN code into a refusal, and never rides on a retry verdict.
  assert.deepEqual(
    classifyIdentityResponse({ status: 403, payload: { error: 'unknown_refusal', ...originNotice } }),
    { kind: 'retry', code: 'auth_unavailable' });
  // A non-empty `hint` string is the only trigger: a bare message adds nothing.
  assert.deepEqual(
    classifyIdentityResponse({ status: 403, payload: { error: 'origin_not_allowed', message: 'x' } }),
    { kind: 'denied', code: 'origin_not_allowed' });
  assert.deepEqual(
    classifyIdentityResponse({ status: 403, payload: { error: 'origin_not_allowed', hint: '', message: 'x' } }),
    { kind: 'denied', code: 'origin_not_allowed' });
  // A 401 credential refusal carries it on the same terms.
  assert.deepEqual(
    classifyIdentityResponse({ status: 401, payload: { error: 'unauthorized', hint: 'origin_invalid', origin: 'null' } }),
    { kind: 'missing', code: 'missing_token', hint: 'origin_invalid', origin: 'null' });
});

test('classifyAuthSignal carries a refusal notice only on its denial verdict', () => {
  const notice = { hint: 'proxy_forwarding_headers', message: 'via proxy' };
  assert.deepEqual(classifyAuthSignal({ status: 403, code: 'loopback_only', ...notice }),
    { kind: 'denied', code: 'loopback_only', ...notice });
  // Every other verdict is unchanged even when a notice rides along.
  assert.deepEqual(classifyAuthSignal({ status: 401, code: '', ...notice }), { kind: 'verify', code: '' });
  assert.deepEqual(classifyAuthSignal({ status: 500, code: '', ...notice }), { kind: 'retry', code: 'auth_unavailable' });
  assert.deepEqual(classifyAuthSignal({ status: 200, ...notice }), { kind: 'none', code: '' });
});

test('a denied desktop identity verdict with a hint writes the server message to the owner-setup status', async () => {
  const statusNode = { textContent: '' };
  const badgeNode = { textContent: '' };
  const dotNode = { classList: { remove() {}, add() {} } };
  const document = {
    getElementById: (id) => ({
      'setup-owner-access-status': statusNode,
      'setup-owner-access-state': badgeNode,
      'setup-owner-access-dot': dotNode,
    }[id] || null),
  };
  const message = 'The browser sent an invalid Origin header (null). Open CTM directly rather than through a proxy or sandboxed page.';
  const fixture = ownerFixture({
    document,
    responses: {
      '/api/auth/me': { ok: false, status: 403, json: async () => ({ error: 'origin_not_allowed', hint: 'origin_invalid', origin: 'null', message }) },
    },
  });
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 401, code: 'missing_token' }),
    { retry: true, terminal: false, verifying: true });
  for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(statusNode.textContent, message, "the server's own one-line message reaches the visible status");
  assert.equal(badgeNode.textContent, 'Local access only');
});

test('an unhinted denied desktop verdict writes nothing (silent return, as before)', async () => {
  const statusNode = { textContent: '' };
  const document = { getElementById: (id) => (id === 'setup-owner-access-status' ? statusNode : null) };
  const fixture = ownerFixture({
    document,
    responses: { '/api/auth/me': { ok: false, status: 403, json: async () => ({ error: 'origin_not_allowed' }) } },
  });
  fixture.access.handleAuthFailure({ status: 401, code: 'missing_token' });
  for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(statusNode.textContent, '', 'an unhinted denial never touches the status surface');
});

test('the trace projects to its allowlist and retains no token, secret, URL or raw error', () => {
  const trace = createRecoveryTrace({ storage: memStorage(), now: () => 1_700_000_000_000 });
  const stored = trace.record({
    v: 99, at: 1, event: 'identity', phase: 'dashboard', status: 200, wsCode: 4004,
    code: 'ctm-secret-token-9f3a', authenticated: true, source: 'device-token',
    lastKnownInstanceId: TRACE_CANARY_URL, assetVersion: TRACE_CANARY_BEARER, generation: 3,
    message: TRACE_CANARY_ERROR, error: TRACE_CANARY_ERROR, token: 'ctm-secret-token-9f3a',
    url: TRACE_CANARY_URL, cookie: 'ctm_token=deadbeef', extra: { nested: true },
  });
  assert.deepEqual(stored, {
    v: 1, at: 1_700_000_000_000, event: 'identity', phase: 'dashboard', status: 200, wsCode: 4004,
    code: '', authenticated: true, source: 'device-token', lastKnownInstanceId: null,
    assetVersion: '', generation: 3,
  });
  assert.deepEqual(Object.keys(stored), ['v', 'at', 'event', 'phase', 'status', 'wsCode', 'code',
    'authenticated', 'source', 'lastKnownInstanceId', 'assetVersion', 'generation']);
  // `at` is the trace's own clock — a caller cannot date a record.
  assert.equal(stored.at, 1_700_000_000_000);

  // Unknown event names are discarded outright; other unknown values are normalized.
  assert.equal(trace.record({ event: 'evil event' }), null);
  assert.equal(trace.record({ event: TRACE_CANARY_ERROR }), null);
  assert.equal(trace.record({}), null);
  assert.equal(trace.read().length, 1, 'only the one well-formed record was kept');

  const normalized = trace.record({
    event: 'navigate', phase: TRACE_CANARY_URL, source: TRACE_CANARY_URL, code: TRACE_CANARY_BEARER,
    lastKnownInstanceId: 'a'.repeat(200), assetVersion: 'a'.repeat(200), status: '200abc',
    wsCode: null, generation: -4, authenticated: 'true',
  });
  assert.deepEqual(normalized, {
    v: 1, at: 1_700_000_000_000, event: 'navigate', phase: '', status: 0, wsCode: 0, code: '',
    authenticated: false, source: null, lastKnownInstanceId: null, assetVersion: '', generation: 0,
  });
  assert.equal(trace.record({ event: 'identity', lastKnownInstanceId: 'ctm-box-a-3456' }).lastKnownInstanceId, 'ctm-box-a-3456');

  const serialized = JSON.stringify(trace.read());
  for (const part of TRACE_CANARY_PARTS) {
    assert.ok(!serialized.includes(part), `${part} is never retained`);
  }
});

test('the trace keeps at most 32 records and 24 hours under a fake clock', () => {
  const start = 1_700_000_000_000;
  let now = start;
  const storage = memStorage();
  const trace = createRecoveryTrace({ storage, now: () => now });
  for (let index = 0; index < 40; index += 1) trace.record({ event: 'identity', status: 200, generation: index });
  const kept = trace.read();
  assert.equal(kept.length, 32, 'at most 32 records');
  assert.equal(kept[0].generation, 8, 'the newest 32 survive');
  assert.equal(kept[31].generation, 39);

  now = start + 86_400_000 - 1;
  assert.equal(trace.read().length, 32, 'inside the 24 h window nothing is purged');
  now = start + 86_400_000;
  assert.equal(trace.read().length, 32, 'the window boundary is inclusive');
  now = start + 86_400_000 + 1;
  assert.deepEqual(trace.read(), [], 'past 24 h every record is purged');
  trace.record({ event: 'identity', generation: 1 });
  assert.equal(JSON.parse(storage.map.get(TRACE_KEY)).length, 1, 'expired entries are not re-persisted');
});

test('10,000 synthetic events retain at most 32 records', () => {
  const start = 1_700_000_000_000;
  let now = start;
  const storage = memStorage();
  const trace = createRecoveryTrace({ storage, now: () => now });
  for (let index = 0; index < 10_000; index += 1) {
    now += 1000;
    trace.record({ event: 'pairing-poll', phase: 'claim', status: 200, source: 'device-token', generation: index });
  }
  const kept = trace.read();
  assert.equal(kept.length, 32);
  assert.equal(kept[31].generation, 9999);
  assert.equal(JSON.parse(storage.map.get(TRACE_KEY)).length, 32);
});

test('malformed storage, a failing store and hostile limits cannot change what the trace records', () => {
  const malformed = memStorage({ [TRACE_KEY]: '{"not":"an array"' });
  const recovered = createRecoveryTrace({ storage: malformed, now: () => 5 });
  assert.deepEqual(recovered.read(), []);
  recovered.record({ event: 'identity', phase: 'dashboard' });
  assert.equal(recovered.read().length, 1, 'the next write replaces unreadable bytes');

  const hostile = memStorage({ [TRACE_KEY]: JSON.stringify([
    { v: 1, at: 4, event: 'navigate', source: TRACE_CANARY_URL, code: TRACE_CANARY_BEARER,
      lastKnownInstanceId: 'ctm-secret-token-9f3a' },
    { event: 'not-an-event' },
    'plain string',
    null,
    { at: 4, event: 'identity', phase: 'claim', source: 'device-token' },
  ]) });
  const reprojected = createRecoveryTrace({ storage: hostile, now: () => 10 });
  assert.deepEqual(reprojected.read(), [
    { v: 1, at: 4, event: 'navigate', phase: '', status: 0, wsCode: 0, code: '', authenticated: false,
      source: null, lastKnownInstanceId: null, assetVersion: '', generation: 0 },
    { v: 1, at: 4, event: 'identity', phase: 'claim', status: 0, wsCode: 0, code: '', authenticated: false,
      source: 'device-token', lastKnownInstanceId: null, assetVersion: '', generation: 0 },
  ], 'stored records are re-projected exactly like fresh ones');
  const reprojectedText = JSON.stringify(reprojected.read());
  for (const part of TRACE_CANARY_PARTS) {
    assert.ok(!reprojectedText.includes(part), `${part} never survives a read`);
  }

  const throwing = {
    getItem() { throw new Error('SecurityError: storage is blocked'); },
    setItem() { throw new Error('QuotaExceededError: storage is full'); },
    removeItem() { throw new Error('SecurityError: storage is blocked'); },
  };
  const memory = createRecoveryTrace({ storage: throwing, now: () => 20 });
  assert.deepEqual(memory.read(), []);
  memory.record({ event: 'storage-unavailable', phase: 'claim' });
  memory.record({ event: 'identity', source: 'device-token', code: 'missing-token' });
  assert.equal(memory.read().length, 2, 'a failing store falls back to memory');
  assert.equal(memory.read()[1].code, 'missing_token');
  memory.clear();
  assert.deepEqual(memory.read(), []);
  assert.equal(createRecoveryTrace({ storage: 'not-a-store', now: () => 20 }).record({ event: 'identity' }).event, 'identity');

  const clamped = createRecoveryTrace({ storage: memStorage(), now: () => 1_700_000_000_000, maxEntries: 10_000 });
  for (let index = 0; index < 40; index += 1) clamped.record({ event: 'identity', generation: index });
  assert.equal(clamped.read().length, 32, 'maxEntries can never exceed the 32-record policy bound');
  const minimum = createRecoveryTrace({ storage: memStorage(), now: () => 1_700_000_000_000, maxEntries: 0 });
  minimum.record({ event: 'identity', generation: 1 });
  minimum.record({ event: 'identity', generation: 2 });
  assert.equal(minimum.read().length, 1, 'a zero/negative limit is clamped, not trusted');
  let clock = 1_700_000_000_000;
  const tenYears = createRecoveryTrace({ storage: memStorage(), now: () => clock, retentionMs: 10 * 365 * 86_400_000 });
  tenYears.record({ event: 'identity', generation: 1 });
  clock += 86_400_000 + 1;
  assert.deepEqual(tenYears.read(), [], 'retentionMs can never exceed the 24 h policy bound');

  // A storage ACCESSOR that throws (not just a call) must not break record/read/clear: the trace is
  // a diagnostic and may never be the reason a logout or a boot fails.
  const accessorThrows = {
    getItem: () => null,
    setItem: () => {},
    get removeItem() { throw new Error('SecurityError: accessor blocked'); },
  };
  const guarded = createRecoveryTrace({ storage: accessorThrows, now: () => 30 });
  guarded.record({ event: 'explicit-logout', phase: 'owner-login', code: 'signed_out' });
  assert.equal(guarded.read().length, 1);
  assert.equal(guarded.read()[0].code, 'signed_out');
  guarded.clear();
  assert.deepEqual(guarded.read(), []);
  const accessorThrowsAtBoot = { get getItem() { throw new Error('SecurityError: accessor blocked'); }, setItem: () => {} };
  assert.doesNotThrow(() => createRecoveryTrace({ storage: accessorThrowsAtBoot, now: () => 30 }).record({ event: 'identity' }));
});

test('a read that prunes or sanitizes the store rewrites it, and an unchanged read writes nothing', () => {
  const start = 1_700_000_000_000;
  // Expired bytes are removed by the READ, not only by the next write.
  const expired = memStorage({ [TRACE_KEY]: JSON.stringify([
    { v: 1, at: start, event: 'identity', phase: 'dashboard' },
    { v: 1, at: start + 86_400_000 + 5, event: 'navigate', phase: 'claim' },
  ]) });
  const trace = createRecoveryTrace({ storage: expired, now: () => start + 86_400_000 + 5 });
  assert.deepEqual(trace.read().map((entry) => entry.event), ['navigate'], 'the expired record is gone from memory');
  assert.deepEqual(JSON.parse(expired.map.get(TRACE_KEY)).map((entry) => entry.event), ['navigate'],
    'and the store no longer holds expired bytes after a read');

  // Hostile bytes are replaced by their sanitized projection on read, canaries included.
  const hostile = memStorage({ [TRACE_KEY]: JSON.stringify([
    { v: 1, at: start, event: 'identity', source: TRACE_CANARY_URL, code: TRACE_CANARY_JWTS[1],
      lastKnownInstanceId: TRACE_CANARY_JWTS[1], assetVersion: TRACE_CANARY_BEARER, generation: 2 },
  ]) });
  const cleaned = createRecoveryTrace({ storage: hostile, now: () => start });
  assert.equal(cleaned.read().length, 1);
  const storedText = hostile.map.get(TRACE_KEY);
  for (const part of TRACE_CANARY_PARTS) assert.ok(!storedText.includes(part), `${part} is gone from the store`);
  assert.equal(JSON.parse(storedText)[0].generation, 2, 'the sanitized record is what survives');

  // An unchanged read rewrites nothing, and reading an empty store never creates the key.
  const quiet = memStorage();
  const quietTrace = createRecoveryTrace({ storage: quiet, now: () => start });
  assert.deepEqual(quietTrace.read(), []);
  assert.equal(quiet.map.has(TRACE_KEY), false, 'reading an empty store does not create the key');
  quietTrace.record({ event: 'identity', generation: 1 });
  const writesAfterRecord = quiet.counts.writes;
  const bytesAfterRecord = quiet.map.get(TRACE_KEY);
  quietTrace.read();
  assert.equal(quiet.counts.writes, writesAfterRecord, 'a clean read writes nothing');
  assert.equal(quiet.map.get(TRACE_KEY), bytesAfterRecord);

  // clear() still wins, and a later read cannot resurrect the bytes it removed.
  quietTrace.clear();
  assert.equal(quiet.counts.removes, 1);
  assert.equal(quiet.map.has(TRACE_KEY), false);
  assert.deepEqual(quietTrace.read(), []);
  assert.equal(quiet.map.has(TRACE_KEY), false, 'a read after clear() never recreates the key');
});

test('labels refuse credential shapes but keep real CTM instance labels and a git asset SHA', () => {
  const trace = createRecoveryTrace({ storage: memStorage(), now: () => 1_700_000_000_000 });
  for (const jwt of TRACE_CANARY_JWTS) {
    const record = trace.record({ event: 'identity', lastKnownInstanceId: jwt, assetVersion: jwt });
    assert.equal(record.lastKnownInstanceId, null, `${jwt} is not an instance id`);
    assert.equal(record.assetVersion, '', `${jwt} is not an asset version`);
  }
  // The real producers stay legal: CTM instance labels (including the clone-detected -<6hex> suffix)
  // and a git asset SHA. This is deliberately NOT a provenance check — what a caller puts in these
  // fields remains the caller's responsibility.
  for (const label of ['ctm-box-a-3456', 'ctm-hosted-primary', 'ctm-fixture-laptop-4567-4f01a8', TRACE_ASSET_SHA]) {
    assert.equal(trace.record({ event: 'identity', lastKnownInstanceId: label }).lastKnownInstanceId, label,
      `${label} is a legal label`);
  }
  assert.equal(trace.record({ event: 'identity', assetVersion: TRACE_ASSET_SHA }).assetVersion, TRACE_ASSET_SHA,
    'a git asset SHA stays legal');
  // ...and a credential-shaped label is still refused however it is spelled.
  for (const refused of [TRACE_CANARY_URL, TRACE_CANARY_BEARER, 'ctm-secret-token-9f3a', 'a'.repeat(129)]) {
    const record = trace.record({ event: 'identity', lastKnownInstanceId: refused, assetVersion: refused });
    assert.equal(record.lastKnownInstanceId, null, `${refused} is not an instance id`);
    assert.equal(record.assetVersion, '', `${refused} is not an asset version`);
  }
  const serialized = JSON.stringify(trace.read());
  for (const part of TRACE_CANARY_PARTS) assert.ok(!serialized.includes(part), `${part} never retained`);
});

test('read() hands out copies and clear() is the only erase', () => {
  const storage = memStorage();
  const trace = createRecoveryTrace({ storage, now: () => 1_700_000_000_000 });
  trace.record({ event: 'explicit-logout', phase: 'owner-login', code: 'signed_out' });
  const [first] = trace.read();
  assert.equal(first.code, 'signed_out');
  first.code = 'tampered';
  first.event = 'navigate';
  assert.equal(trace.read()[0].code, 'signed_out', 'read() hands out copies');
  assert.equal(storage.map.has(TRACE_KEY), true, 'records persist under the documented key');
  trace.clear();
  assert.deepEqual(trace.read(), []);
  assert.equal(storage.map.has(TRACE_KEY), false, 'clear() removes the persisted key');
});

test('the same files export the same API as browser scripts, and share one code vocabulary', () => {
  const sandbox = vm.createContext({});
  // Both reads are literal, so the impact graph owns the edge (no @test-inputs header needed) and
  // the two files are loaded in the same order public/index.html and public/m/index.html use.
  vm.runInContext(fs.readFileSync(path.join(CTM_ROOT, 'public', 'js', 'auth-recovery-policy.js'), 'utf8'),
    sandbox, { filename: 'auth-recovery-policy.js' });
  vm.runInContext(fs.readFileSync(path.join(CTM_ROOT, 'public', 'js', 'auth-recovery-trace.js'), 'utf8'),
    sandbox, { filename: 'auth-recovery-trace.js' });
  assert.equal(typeof sandbox.CTMAuthRecoveryPolicy.normalizeAuthCode, 'function');
  assert.equal(typeof sandbox.CTMAuthRecoveryPolicy.classifyIdentityResponse, 'function');
  assert.equal(typeof sandbox.CTMAuthRecoveryPolicy.classifyAuthSignal, 'function');
  assert.equal(typeof sandbox.CTMAuthRecoveryTrace.createRecoveryTrace, 'function');
  for (const input of [
    { status: 200, payload: { auth: { authenticated: true, source: 'device-token' } } },
    { status: 200, payload: { auth: { authenticated: false, source: 'missing-token' } } },
    { status: 401, payload: { auth_error: 'token_revoked' } },
    { status: 401, payload: null },
    { status: 503, payload: { auth_error: 'token_revoked' } },
    { status: 403, payload: { auth_error: 'insufficient_scope' } },
  ]) {
    assert.deepEqual(plain(sandbox.CTMAuthRecoveryPolicy.classifyIdentityResponse(input)), classifyIdentityResponse(input),
      'the browser and CommonJS classifiers agree');
  }
  assert.deepEqual(plain(sandbox.CTMAuthRecoveryPolicy.classifyAuthSignal({ socketCode: 4004 })), { kind: 'verify', code: '' });
  // The browser trace validates codes through the same policy — never a second, older vocabulary.
  const browserTrace = sandbox.CTMAuthRecoveryTrace.createRecoveryTrace({ now: () => 1000 });
  assert.equal(browserTrace.record({ event: 'socket-close', socketCode: 4004, code: 'device_token_revoked' }).code, 'token_revoked');
  assert.equal(browserTrace.record({ event: 'socket-close', code: 'not-a-code' }).code, '');
  assert.equal(browserTrace.read().length, 2);
});

test('both modules load before every auth consumer in desktop, phone, claim and the phone shell', () => {
  const desktop = fs.readFileSync(path.join(CTM_ROOT, 'public', 'index.html'), 'utf8');
  const phone = fs.readFileSync(path.join(CTM_ROOT, 'public', 'm', 'index.html'), 'utf8');
  const claim = fs.readFileSync(path.join(CTM_ROOT, 'public', 'm', 'claim.html'), 'utf8');
  const shell = fs.readFileSync(path.join(CTM_ROOT, 'public', 'm', 'sw.js'), 'utf8');

  const desktopPolicy = desktop.indexOf('<script src="js/auth-recovery-policy.js?v=__CTM_ASSET_EPOCH__"></script>');
  const desktopTrace = desktop.indexOf('<script src="js/auth-recovery-trace.js?v=__CTM_ASSET_EPOCH__"></script>');
  const desktopConsumer = desktop.indexOf('<script src="js/desktop-auth-bootstrap.js');
  assert.ok(desktopPolicy > 0 && desktopPolicy < desktopTrace && desktopTrace < desktopConsumer,
    'desktop loads policy, then trace, then DesktopOwnerAccess');

  const phonePolicy = phone.indexOf('<script src="/js/auth-recovery-policy.js?v=__CTM_MOBILE_ASSET__"></script>');
  const phoneTrace = phone.indexOf('<script src="/js/auth-recovery-trace.js?v=__CTM_MOBILE_ASSET__"></script>');
  const phoneConsumer = phone.indexOf('<script src="/js/desktop-auth-bootstrap.js');
  assert.ok(phonePolicy > 0 && phonePolicy < phoneTrace && phoneTrace < phoneConsumer,
    'the phone page loads the same two files before its auth consumer');

  const claimPolicy = claim.indexOf('<script src="/js/auth-recovery-policy.js?v=__CTM_MOBILE_ASSET__"></script>');
  const claimTrace = claim.indexOf('<script src="/js/auth-recovery-trace.js?v=__CTM_MOBILE_ASSET__"></script>');
  const claimConsumer = claim.indexOf('var params = new URLSearchParams(location.search)');
  assert.ok(claimPolicy > 0 && claimPolicy < claimTrace && claimTrace < claimConsumer,
    'the claim page loads both before its inline claim consumer');

  const shellPolicy = shell.indexOf("'/js/auth-recovery-policy.js?v=__CTM_MOBILE_ASSET__'");
  const shellTrace = shell.indexOf("'/js/auth-recovery-trace.js?v=__CTM_MOBILE_ASSET__'");
  const shellConsumer = shell.indexOf("'/js/desktop-auth-bootstrap.js?v=__CTM_MOBILE_ASSET__'");
  assert.ok(shellPolicy > 0 && shellPolicy < shellTrace && shellTrace < shellConsumer,
    'the cached phone shell precaches both in dependency order');
});
