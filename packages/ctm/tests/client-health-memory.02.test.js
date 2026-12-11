'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const DesktopOwnerAccessModule = require('../public/js/desktop-auth-bootstrap');
function createOwnerTransportFixture({ omitInitialFetch = false } = {}) {
  const calls = [];
  const listeners = [];
  const removedListeners = [];
  const timers = [];
  const clearedTimers = [];
  const hooks = {
    authRequired: [], deviceAuthRequired: [], retryable: [], deviceRetryable: [],
    ownerReady: [], deviceReady: [], requestError: [], logout: [], logoutError: [],
  };
  const sockets = [];
  const elements = new Map();
  let phase = 'A';
  let interceptor = null;
  let nextTimer = 0;
  const location = {
    origin: 'https://ctm.example.test', protocol: 'https:', host: 'ctm.example.test',
    pathname: '/', hostname: 'ctm.example.test', assigned: '',
    assign(value) { this.assigned = value; },
  };
  const document = {
    visibilityState: 'visible',
    addEventListener(type, callback, options) { listeners.push({ type, callback, options }); },
    removeEventListener(type, callback, options) { removedListeners.push({ type, callback, options }); },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {
        id, hidden: false, disabled: false, value: '', textContent: '', style: {}, dataset: {},
        classList: { remove() {}, add() {} }, options: [],
        appendChild() {}, removeChild() {},
      });
      return elements.get(id);
    },
    createElement(tag) { return { tag, dataset: {}, classList: { add() {}, remove() {} } }; },
  };
  const response = (payload, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  });
  const rawFetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
    const call = { url, input, init, phase };
    calls.push(call);
    const intercepted = interceptor?.(call);
    if (intercepted !== undefined) return intercepted;
    if (url.pathname === '/api/auth/owner/status') return response({ configured: true, state: 'bound' });
    if (url.pathname === '/api/auth/me') return response({ auth: {
      authenticated: true,
      isLoopback: false,
      source: 'microsoft-owner-session',
      principal: { kind: 'owner' },
      ownerSessionId: 'owner-shared-session',
      ownerGeneration: 7,
    } });
    if (url.pathname === '/api/auth/owner/session') return response({
      csrfToken: `csrf-${phase}`,
      sessionId: 'same-session-id',
      displayLabel: `Owner ${phase}`,
    });
    if (url.pathname === '/api/auth/ws-ticket') return response({ ticket: `ticket-${phase}` });
    if (url.pathname === '/api/auth/owner/activity') return response({}, 204);
    if (url.pathname === '/api/auth/microsoft/logout') return response({}, 204);
    return response({ ok: true }, 200);
  };
  const window = {
    location,
    document,
    URL,
    Headers,
    Request,
    fetch: rawFetch,
    setTimeout(callback, delay) { const id = nextTimer++; timers.push({ id, callback, delay }); return id; },
    clearTimeout(id) { clearedTimers.push(id); },
    confirm: () => true,
    WebSocket: class FakeWebSocket {
      constructor(url, protocols) { this.url = url; this.protocols = protocols; sockets.push(this); }
    },
  };
  const accessOptions = {
    window,
    legacyToken: 'fixture-legacy-token',
    onAuthRequired: value => hooks.authRequired.push(value),
    onDeviceAuthRequired: value => hooks.deviceAuthRequired.push(value),
    onRetryableFailure: value => hooks.retryable.push(value),
    onDeviceRetryableFailure: value => hooks.deviceRetryable.push(value),
    onOwnerReady: value => hooks.ownerReady.push(value),
    onDeviceReady: value => hooks.deviceReady.push(value),
    onRequestError: value => hooks.requestError.push(value),
    onLogout: () => hooks.logout.push('logout'),
    onLogoutError: value => hooks.logoutError.push(value),
  };
  if (!omitInitialFetch) accessOptions.fetch = rawFetch;
  const access = DesktopOwnerAccessModule.createDesktopOwnerAccess(accessOptions);
  return {
    access, calls, listeners, removedListeners, timers, clearedTimers, hooks, location, window, sockets,
    rawFetch,
    setPhase(value) { phase = value; },
    setInterceptor(value) { interceptor = value; },
    response,
  };
}
function deferredResult() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function createReconnectClock() {
  const entries = [];
  let nextId = 0;
  return {
    entries,
    setTimeout(callback, delay) {
      const entry = { id: nextId++, callback, delay, cancelled: false };
      entries.push(entry);
      return entry.id;
    },
    clearTimeout(id) {
      const entry = entries.find(candidate => candidate.id === id);
      if (entry) entry.cancelled = true;
    },
    fire(id, { evenIfCancelled = false } = {}) {
      const entry = entries.find(candidate => candidate.id === id);
      assert.ok(entry, `timer ${id} should have been scheduled`);
      if (!entry.cancelled || evenIfCancelled) entry.callback();
    },
  };
}
test('actual owner logout ignores A completion after B preparation and preserves current failed logout', async () => {
  const fixture = createOwnerTransportFixture();
  await fixture.access.prepareDesktopAccess();
  const logoutGate = deferredResult();
  const logoutErrorGate = deferredResult();
  const logoutEntered = deferredResult();
  const logoutErrorEntered = deferredResult();
  fixture.setInterceptor(call => {
    if (call.url.pathname === '/api/auth/microsoft/logout' && call.phase === 'A') {
      logoutEntered.resolve(call);
      return logoutGate.promise;
    }
    if (call.url.pathname === '/api/auth/microsoft/logout' && call.phase === 'B') {
      logoutErrorEntered.resolve(call);
      return logoutErrorGate.promise;
    }
    if (call.url.pathname === '/api/auth/microsoft/logout' && call.phase === 'C') {
      return fixture.response({ error: 'owner_auth_unavailable' }, 503);
    }
    return undefined;
  });
  const oldLogout = fixture.access.logout();
  const logoutCall = await logoutEntered.promise;
  assert.equal(new Headers(logoutCall.init.headers).get('x-ctm-csrf'), 'csrf-A');

  fixture.setPhase('B');
  await fixture.access.prepareDesktopAccess();
  logoutGate.resolve(fixture.response({}, 204));
  assert.equal(await oldLogout, false);
  assert.equal(fixture.access.isOwnerActive(), true);
  assert.equal(fixture.access.isMutationBlocked(), false);
  assert.equal(fixture.access.getDiagnosticTransport().headers['X-CTM-CSRF'], 'csrf-B');
  assert.deepEqual(fixture.hooks.logout, []);
  assert.equal(fixture.location.assigned, '');

  const oldFailedLogout = fixture.access.logout();
  await logoutErrorEntered.promise;
  fixture.setPhase('C');
  await fixture.access.prepareDesktopAccess();
  logoutErrorGate.reject(new Error('late A logout transport failure'));
  assert.equal(await oldFailedLogout, false);
  assert.deepEqual(fixture.hooks.logoutError, [], 'a stale logout rejection cannot invoke B logout-error hooks');
  assert.equal(fixture.access.getDiagnosticTransport().headers['X-CTM-CSRF'], 'csrf-C');

  assert.equal(await fixture.access.logout(), false, 'a current failed logout remains failed');
  assert.equal(fixture.access.isOwnerActive(), true);
  assert.equal(fixture.access.getDiagnosticTransport().headers['X-CTM-CSRF'], 'csrf-C');
  assert.deepEqual(fixture.hooks.logout, []);
  assert.equal(fixture.hooks.logoutError.at(-1).code, 'owner_auth_unavailable');
});
test('actual configure and logout revocation fence old transport work', async () => {
  const fixture = createOwnerTransportFixture();
  await fixture.access.prepareDesktopAccess();
  const requestEntered = deferredResult();
  const requestGate = deferredResult();
  fixture.setInterceptor(call => {
    if (call.url.pathname !== '/api/private/configure' || call.phase !== 'A') return undefined;
    requestEntered.resolve();
    return requestGate.promise;
  });
  const oldFetch = fixture.window.fetch('/api/private/configure');
  await requestEntered.promise;
  fixture.setPhase('B');
  const nextRawFetch = async (...args) => fixture.rawFetch(...args);
  fixture.access.configure({ fetch: nextRawFetch });
  requestGate.resolve(fixture.response({ error: 'owner_session_expired' }, 401));
  await oldFetch;
  assert.deepEqual(fixture.hooks.authRequired, [], 'configure invalidates the old in-flight context');
  assert.equal(fixture.access.isMutationBlocked(), false);
  assert.equal(fixture.access.getDiagnosticTransport().headers['X-CTM-CSRF'], 'csrf-A',
    'configure rotates operation ownership without fabricating a new authenticated session');
  await fixture.access.prepareReconnect();
  assert.match(fixture.access.openWebSocket().protocols[1], /^ctm-ticket\.ticket-B$/u);

  const logoutFixture = createOwnerTransportFixture();
  await logoutFixture.access.prepareDesktopAccess();
  const privateRequestEntered = deferredResult();
  const privateRequestGate = deferredResult();
  logoutFixture.setInterceptor(call => {
    if (call.url.pathname !== '/api/private/logout-epoch') return undefined;
    privateRequestEntered.resolve();
    return privateRequestGate.promise;
  });
  const preLogoutFetch = logoutFixture.window.fetch('/api/private/logout-epoch');
  await privateRequestEntered.promise;
  assert.equal(await logoutFixture.access.logout(), true);
  privateRequestGate.resolve(logoutFixture.response({ error: 'owner_session_expired' }, 401));
  await preLogoutFetch;
  assert.deepEqual(logoutFixture.hooks.authRequired, [], 'confirmed logout retires in-flight request effects');
  assert.equal(logoutFixture.access.isOwnerActive(), false);
  assert.equal(logoutFixture.hooks.logout.length, 1);
  assert.equal(logoutFixture.location.assigned, '/owner-login.html?code=signed_out&return_to=%2F');
});
test('configure detaches A preparation and its finalizer cannot clear coalesced B preparation', async () => {
  const fixture = createOwnerTransportFixture();
  const statusA = deferredResult();
  const statusAEntered = deferredResult();
  const sessionB = deferredResult();
  const sessionBEntered = deferredResult();
  fixture.setInterceptor(call => {
    if (call.url.pathname === '/api/auth/owner/status' && call.phase === 'A') {
      statusAEntered.resolve();
      return statusA.promise;
    }
    if (call.url.pathname === '/api/auth/owner/session' && call.phase === 'B') {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => { sessionBEntered.resolve(); return sessionB.promise; },
      });
    }
    return undefined;
  });
  const preparationA = fixture.access.prepareDesktopAccess();
  await statusAEntered.promise;

  fixture.setPhase('B');
  const fetchB = async (...args) => fixture.rawFetch(...args);
  fixture.access.configure({ fetch: fetchB });
  const preparationB = fixture.access.prepareDesktopAccess();
  await sessionBEntered.promise;
  statusA.resolve(fixture.response({ configured: true, state: 'bound' }));
  await assert.rejects(preparationA, error => error.code === 'owner_access_stale');

  const coalescedB = fixture.access.prepareDesktopAccess();
  assert.strictEqual(coalescedB, preparationB, 'A finalizer cannot detach or replace B preparation');
  sessionB.resolve({ csrfToken: 'csrf-B', sessionId: 'same-session-id', displayLabel: 'Owner B' });
  await Promise.all([preparationB, coalescedB]);
  assert.equal(fixture.access.getDiagnosticTransport().headers['X-CTM-CSRF'], 'csrf-B');
  assert.equal(fixture.calls.filter(call => call.url.pathname === '/api/auth/owner/status' && call.phase === 'B').length, 1);
});
test('actual reconnect coordinator ignores A success after stop and B start', async () => {
  const fixture = createOwnerTransportFixture();
  await fixture.access.prepareDesktopAccess();
  const timers = createReconnectClock();
  const ticketA = deferredResult();
  const ticketAEntered = deferredResult();
  fixture.setInterceptor(call => {
    if (call.url.pathname === '/api/auth/ws-ticket' && call.phase === 'A') {
      ticketAEntered.resolve();
      return ticketA.promise;
    }
    return undefined;
  });
  let prepareCalls = 0;
  let connectCalls = 0;
  const preparations = [];
  const connected = deferredResult();
  const coordinator = fixture.access.createReconnectCoordinator({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    prepareReconnect() {
      prepareCalls += 1;
      const preparation = fixture.access.prepareReconnect();
      preparations.push(preparation);
      return preparation;
    },
    connect() {
      connectCalls += 1;
      const socket = fixture.access.openWebSocket();
      connected.resolve(socket);
      return socket;
    },
    isCurrent: () => true,
    isReady: () => false,
    isClosed: () => false,
    handleAuthFailure: error => fixture.access.handleAuthFailure(error),
    transitionDeadline: () => ({ retryDelayMs: 9 }),
  });

  coordinator.start({ retryDelayMs: 0 });
  timers.fire(0);
  await ticketAEntered.promise;
  coordinator.stop();
  fixture.setPhase('B');
  coordinator.start({ retryDelayMs: 0 });
  timers.fire(1);
  const socketB = await connected.promise;
  assert.equal(socketB.protocols[1], 'ctm-ticket.ticket-B');
  assert.equal(fixture.sockets.length, 1);
  const bPoll = timers.entries.at(-1);

  ticketA.resolve(fixture.response({ ticket: 'ticket-A' }));
  await preparations[0];
  await Promise.resolve();

  assert.equal(prepareCalls, 2);
  assert.equal(connectCalls, 1, 'late A success must not call connect after B owns the coordinator');
  assert.equal(fixture.sockets.length, 1, 'late A success must not connect or consume another ticket');
  assert.equal(fixture.sockets[0], socketB);
  assert.equal(bPoll.cancelled, false, 'late A completion must preserve B readiness polling');
  assert.equal(coordinator.isRunning(), true, 'late A completion must not stop B');
  assert.equal(coordinator.attempts(), 1, 'late A completion must not mutate B attempt count');
});
test('actual reconnect coordinator ignores A rejection after stop and B start', async () => {
  const fixture = createOwnerTransportFixture();
  await fixture.access.prepareDesktopAccess();
  const timers = createReconnectClock();
  const ticketA = deferredResult();
  const ticketAEntered = deferredResult();
  fixture.setInterceptor(call => {
    if (call.url.pathname === '/api/auth/ws-ticket' && call.phase === 'A') {
      ticketAEntered.resolve();
      return ticketA.promise;
    }
    return undefined;
  });
  const connected = deferredResult();
  let preparationA;
  let prepareCalls = 0;
  const coordinator = fixture.access.createReconnectCoordinator({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    prepareReconnect() {
      prepareCalls += 1;
      const preparation = fixture.access.prepareReconnect();
      if (prepareCalls === 1) preparationA = preparation;
      return preparation;
    },
    connect() {
      const socket = fixture.access.openWebSocket();
      connected.resolve(socket);
      return socket;
    },
    isCurrent: () => true,
    isReady: () => false,
    isClosed: () => false,
    handleAuthFailure: error => fixture.access.handleAuthFailure(error),
    transitionDeadline: () => ({ retryDelayMs: 11 }),
  });
  coordinator.start({ retryDelayMs: 0 });
  timers.fire(0);
  await ticketAEntered.promise;
  coordinator.stop();
  fixture.setPhase('B');
  coordinator.start({ retryDelayMs: 0 });
  timers.fire(1);
  await connected.promise;
  const bPoll = timers.entries.at(-1);
  const attemptCountB = coordinator.attempts();

  ticketA.resolve(fixture.response({ error: 'owner_auth_unavailable' }, 503));
  await assert.rejects(preparationA);
  await Promise.resolve();

  assert.deepEqual(fixture.hooks.retryable, [], 'stale A rejection must not reach actual adapter auth policy');
  assert.equal(timers.entries.at(-1), bPoll, 'stale A rejection must not schedule a new retry');
  assert.equal(bPoll.cancelled, false, 'stale A rejection must preserve B readiness polling');
  assert.equal(coordinator.attempts(), attemptCountB);
  assert.equal(coordinator.isRunning(), true);
  assert.equal(fixture.sockets.length, 1);
});
test('actual reconnect coordinator stays stopped when an A rejection arrives without B', async () => {
  const fixture = createOwnerTransportFixture();
  await fixture.access.prepareDesktopAccess();
  const timers = createReconnectClock();
  const ticketA = deferredResult();
  const ticketAEntered = deferredResult();
  fixture.setInterceptor(call => {
    if (call.url.pathname === '/api/auth/ws-ticket' && call.phase === 'A') {
      ticketAEntered.resolve();
      return ticketA.promise;
    }
    return undefined;
  });
  let preparationA;
  let transitionCalls = 0;
  let stoppedCalls = 0;
  const coordinator = fixture.access.createReconnectCoordinator({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    prepareReconnect() {
      preparationA = fixture.access.prepareReconnect();
      return preparationA;
    },
    connect: () => fixture.access.openWebSocket(),
    handleAuthFailure: error => fixture.access.handleAuthFailure(error),
    transitionDeadline() { transitionCalls += 1; return { retryDelayMs: 17 }; },
    onStopped() { stoppedCalls += 1; },
  });
  coordinator.start({ retryDelayMs: 0 });
  timers.fire(0);
  await ticketAEntered.promise;
  coordinator.stop();

  ticketA.resolve(fixture.response({ error: 'owner_auth_unavailable' }, 503));
  await assert.rejects(preparationA);

  assert.equal(coordinator.isRunning(), false);
  assert.equal(fixture.hooks.retryable.length, 0);
  assert.equal(transitionCalls, 0);
  assert.equal(stoppedCalls, 0);
  assert.equal(timers.entries.length, 1, 'retired failure cannot schedule another loop');
});
test('current reconnect preserves READY, terminal-auth stop, and bounded retry behavior', async () => {
  const fixture = createOwnerTransportFixture();
  await fixture.access.prepareDesktopAccess();
  const timers = createReconnectClock();
  const connected = deferredResult();
  let reconnected = 0;
  const coordinator = fixture.access.createReconnectCoordinator({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    prepareReconnect: () => fixture.access.prepareReconnect(),
    connect() {
      const socket = fixture.access.openWebSocket();
      connected.resolve(socket);
      return socket;
    },
    isCurrent: () => true,
    isReady: socket => socket.readyState === 1 && socket.hello === true,
    isClosed: socket => socket.readyState === 3,
    handleAuthFailure: error => fixture.access.handleAuthFailure(error),
    onReconnected: () => { reconnected += 1; },
    now: () => 0,
  });
  coordinator.start({ retryDelayMs: 0 });
  timers.fire(0);
  const socket = await connected.promise;
  const readyPoll = timers.entries.at(-1);
  socket.hello = true;
  socket.readyState = 1;
  timers.fire(readyPoll.id);
  assert.equal(reconnected, 1);
  assert.equal(coordinator.isRunning(), false);

  const terminalTimers = createReconnectClock();
  const stopped = deferredResult();
  const terminalError = Object.assign(new Error('owner expired'), { status: 401, code: 'owner_session_expired' });
  // An action 401 is ambiguous by itself: nothing may stop the coordinator until this owner's RAW
  // identity read has refused the credential too. The fixture's owner fixture answers
  // a valid 200 owner, so the terminal verdict is supplied here by a real refusal of the credential.
  const identityReadsBefore = fixture.calls.filter(call => call.url.pathname === '/api/auth/me').length;
  fixture.setInterceptor(call => call.url.pathname === '/api/auth/me'
    ? fixture.response({ error: 'owner_session_expired' }, 401) : undefined);
  assert.deepEqual(fixture.access.handleAuthFailure(terminalError), { retry: true, terminal: false, verifying: true });
  const rawVerdict = await fixture.access.verifyIdentity();
  assert.deepEqual(rawVerdict.verdict, { kind: 'terminal', code: 'owner_session_expired' },
    'the terminal verdict is the raw identity read\'s own refusal');
  assert.equal(fixture.calls.filter(call => call.url.pathname === '/api/auth/me').length, identityReadsBefore + 1,
    'one action 401 costs exactly one raw identity read');
  assert.equal(fixture.access.isMutationBlocked(), true, 'the raw 401 owner_session_expired is the terminal verdict');
  assert.deepEqual(fixture.hooks.authRequired.at(-1), { code: 'owner_session_expired' });
  assert.equal(fixture.access.getDiagnosticTransport(), null);

  const terminal = fixture.access.createReconnectCoordinator({
    setTimeout: terminalTimers.setTimeout,
    clearTimeout: terminalTimers.clearTimeout,
    prepareReconnect: () => Promise.reject(terminalError),
    handleAuthFailure: error => fixture.access.handleAuthFailure(error),
    onStopped: error => stopped.resolve(error),
  });
  terminal.start({ retryDelayMs: 0 });
  terminalTimers.fire(0);
  assert.strictEqual(await stopped.promise, terminalError, 'an authoritatively blocked context stops with the exact error');
  assert.equal(terminal.isRunning(), false);

  // A retry case must start from a genuinely usable owner: clear the raw refusal and prepare again.
  fixture.setInterceptor(null);
  await fixture.access.prepareDesktopAccess();
  assert.equal(fixture.access.isMutationBlocked(), false, 'a fresh preparation restores a usable owner');

  const retryTimers = createReconnectClock();
  const deadlineReached = deferredResult();
  const retryable = fixture.access.createReconnectCoordinator({
    setTimeout: retryTimers.setTimeout,
    clearTimeout: retryTimers.clearTimeout,
    maxBackoffMs: 30_000,
    prepareReconnect: () => Promise.reject(Object.assign(new Error('owner unavailable'), {
      status: 503, code: 'owner_auth_unavailable',
    })),
    handleAuthFailure: error => fixture.access.handleAuthFailure(error),
    transitionDeadline() { deadlineReached.resolve(); return { retryDelayMs: 70_000 }; },
  });
  retryable.start({ retryDelayMs: 0 });
  retryTimers.fire(0);
  await deadlineReached.promise;
  assert.equal(retryable.isRunning(), true);
  assert.equal(retryTimers.entries.at(-1).delay, 30_000);
  assert.equal(fixture.hooks.retryable.at(-1).code, 'owner_auth_unavailable');
});
test('actual reconnect coordinator makes a retired A readiness timer inert after B starts', async () => {
  const fixture = createOwnerTransportFixture();
  await fixture.access.prepareDesktopAccess();
  const timers = createReconnectClock();
  let currentSocket = null;
  let readinessChecks = 0;
  let currentChecks = 0;
  let deadlineCalls = 0;
  const coordinator = fixture.access.createReconnectCoordinator({
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    prepareReconnect: () => fixture.access.prepareReconnect(),
    connect() {
      currentSocket = fixture.access.openWebSocket();
      return currentSocket;
    },
    isCurrent: socket => { currentChecks += 1; return socket === currentSocket; },
    isReady: () => { readinessChecks += 1; return false; },
    isClosed: () => false,
    handleAuthFailure: error => fixture.access.handleAuthFailure(error),
    transitionDeadline: () => { deadlineCalls += 1; return { retryDelayMs: 13 }; },
  });
  coordinator.start({ retryDelayMs: 0 });
  timers.fire(0);
  while (fixture.sockets.length < 1) await Promise.resolve();
  const aPoll = timers.entries.at(-1);
  coordinator.stop();
  fixture.setPhase('B');
  coordinator.start({ retryDelayMs: 0 });
  timers.fire(2);
  while (fixture.sockets.length < 2) await Promise.resolve();
  const bPoll = timers.entries.at(-1);
  const checksBeforeStalePoll = readinessChecks;
  const currentChecksBeforeStalePoll = currentChecks;
  const deadlineCallsBeforeStalePoll = deadlineCalls;

  timers.fire(aPoll.id, { evenIfCancelled: true });

  assert.equal(readinessChecks, checksBeforeStalePoll, 'A readiness callback cannot inspect state after B starts');
  assert.equal(currentChecks, currentChecksBeforeStalePoll, 'A readiness callback cannot query B currentness');
  assert.equal(deadlineCalls, deadlineCallsBeforeStalePoll, 'A readiness callback cannot invoke transition policy');
  assert.equal(bPoll.cancelled, false, 'A readiness callback cannot cancel B timer');
  assert.equal(timers.entries.at(-1), bPoll, 'A readiness callback cannot replace B timer ownership');
  assert.equal(coordinator.attempts(), 1);
  assert.equal(coordinator.isRunning(), true);
});
test('callback-only configure preserves raw fetch when window.fetch is the installed wrapper', async () => {
  const fixture = createOwnerTransportFixture({ omitInitialFetch: true });
  await fixture.access.prepareDesktopAccess();
  const rawFetch = fixture.access.getRawFetch();
  const installedWrapper = fixture.window.fetch;
  assert.notEqual(rawFetch, installedWrapper);

  fixture.access.configure({ onAuthRequired: value => fixture.hooks.authRequired.push({ callbackOnly: true, ...value }) });

  assert.strictEqual(fixture.access.getRawFetch(), rawFetch, 'callback-only configure retains the captured underlying transport');
  assert.strictEqual(fixture.window.fetch, installedWrapper, 'callback-only configure leaves the installed wrapper intact');
  const controller = new AbortController();
  const request = new Request(`${fixture.location.origin}/api/private/configure-callback?token=fixture-legacy-token`, {
    method: 'POST',
    body: 'request-body-preserved',
    headers: { Authorization: 'Bearer fixture-legacy-token', 'X-Unrelated': 'preserved' },
    signal: controller.signal,
  });
  const before = fixture.calls.length;
  const response = await fixture.window.fetch(request);

  assert.equal(response.status, 200);
  assert.equal(fixture.calls.length, before + 1, 'the raw transport must dispatch exactly once');
  const dispatched = fixture.calls.at(-1);
  assert.equal(dispatched.url.searchParams.has('token'), false);
  assert.equal(dispatched.input.method, 'POST');
  assert.equal(await dispatched.input.clone().text(), 'request-body-preserved');
  assert.equal(dispatched.input.signal.aborted, false);
  controller.abort();
  assert.equal(dispatched.input.signal.aborted, true, 'the inherited request signal remains connected');
  assert.equal(new Headers(dispatched.init.headers).get('x-ctm-csrf'), 'csrf-A');
  assert.equal(new Headers(dispatched.init.headers).get('x-unrelated'), 'preserved');
  assert.equal(new Headers(dispatched.init.headers).has('authorization'), false);
});
test('current owner action denial and retryable transport retain their taxonomy', async () => {
  const fixture = createOwnerTransportFixture();
  await fixture.access.prepareDesktopAccess();
  fixture.setInterceptor(call => {
    if (call.url.pathname === '/api/private/action-denied') {
      return Promise.resolve({ ok: false, status: 403, clone: () => ({ json: async () => ({ error: 'owner_action_denied' }) }) });
    }
    return undefined;
  });
  const denied = await fixture.window.fetch('/api/private/action-denied', { method: 'POST' });
  assert.equal(denied.status, 403);
  assert.equal(fixture.access.isMutationBlocked(), false);
  assert.deepEqual(fixture.hooks.authRequired, []);
  assert.deepEqual(fixture.access.handleAuthFailure({ status: 503, code: 'owner_auth_unavailable' }), {
    retry: true, terminal: false,
  });
  assert.deepEqual(fixture.hooks.retryable, [{ code: 'owner_auth_unavailable' }]);

  // An action 401 is an ambiguous ACTION verdict, never terminal by itself: while the raw identity
  // read still proves a valid owner credential the principal stays usable, no sign-out fires, and
  // the failed action is never replayed on the caller's behalf.
  const actionCallsBefore = fixture.calls.filter(call => call.url.pathname === '/api/private/action-expired').length;
  fixture.setInterceptor(call => call.url.pathname === '/api/private/action-expired'
    ? Promise.resolve(fixture.response({ error: 'owner_session_expired' }, 401)) : undefined);
  const actionExpired = await fixture.window.fetch('/api/private/action-expired', { method: 'POST' });
  assert.equal(actionExpired.status, 401);
  // The await joins the single-flight raw read the action failure started; its application runs before
  // this continuation, so the verdict is asserted without a sleep and without a queue drain.
  const usableVerdict = await fixture.access.verifyIdentity();
  assert.deepEqual(usableVerdict.verdict, { kind: 'authenticated', code: '' },
    'the raw read still proves a valid owner credential');
  assert.equal(fixture.calls.filter(call => call.url.pathname === '/api/private/action-expired').length,
    actionCallsBefore + 1, 'a non-terminal identity verdict never replays the action');
  assert.equal(fixture.access.isOwnerActive(), true);
  assert.equal(fixture.access.isMutationBlocked(), false, 'a raw 200 owner credential keeps the principal usable');
  assert.deepEqual(fixture.hooks.authRequired, [], 'a merely action-local 401 never signs the owner out');

  // The SAME action verdict becomes terminal once the raw identity read itself refuses the credential.
  fixture.setInterceptor(call => {
    if (call.url.pathname === '/api/auth/me') return fixture.response({ error: 'owner_session_expired' }, 401);
    if (call.url.pathname === '/api/private/current-expiry') {
      return Promise.resolve(fixture.response({ error: 'owner_session_expired' }, 401));
    }
    return undefined;
  });
  await fixture.window.fetch('/api/private/current-expiry');
  const blockedVerdict = await fixture.access.verifyIdentity();
  assert.deepEqual(blockedVerdict.verdict, { kind: 'terminal', code: 'owner_session_expired' });
  assert.equal(fixture.access.isMutationBlocked(), true);
  assert.deepEqual(fixture.hooks.authRequired, [{ code: 'owner_session_expired' }]);
  assert.equal(fixture.access.getDiagnosticTransport(), null);
});
test('owner setup inner request drops an A auth result after B preparation', async () => {
  const fixture = createOwnerTransportFixture();
  await fixture.access.prepareDesktopAccess();
  const body = deferredResult();
  const bodyEntered = deferredResult();
  const requestEntered = deferredResult();
  fixture.setInterceptor(call => {
    if (call.url.pathname !== '/api/auth/owner/status' || call.phase !== 'A') return undefined;
    requestEntered.resolve();
    return Promise.resolve({
      ok: false,
      status: 403,
      clone: () => ({ json: () => body.promise }),
      json: () => { bodyEntered.resolve(); return body.promise; },
    });
  });
  const oldLoad = fixture.access.loadMicrosoftOwnerAccess();
  await requestEntered.promise;
  await bodyEntered.promise;
  fixture.setPhase('B');
  await fixture.access.prepareDesktopAccess();
  body.resolve({ error: 'owner_session_expired' });
  await oldLoad;
  assert.equal(fixture.access.isOwnerActive(), true);
  assert.equal(fixture.access.getDiagnosticTransport().headers['X-CTM-CSRF'], 'csrf-B');
  assert.deepEqual(fixture.hooks.authRequired, []);
});
