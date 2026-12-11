'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { createMobilePrincipalAccess, createPreparationRetry } = require('../public/m/principal-access');
function extractMobileAppFunction(name, dependencies) {
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  let start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} exists in the mobile app`);
  if (source.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  const open = source.indexOf('{', start);
  let depth = 0, quote = '', escaped = false, lineComment = false, blockComment = false;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    // Skip comments too: a quote or an apostrophe inside a `//`/`/* */` comment must never open a
    // string, or the brace matcher runs past the function's closing brace into later declarations.
    if (lineComment) { if (char === '\n') lineComment = false; continue; }
    if (blockComment) { if (char === '*' && next === '/') { blockComment = false; index += 1; } continue; }
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '/' && next === '/') { lineComment = true; index += 1; continue; }
    if (char === '/' && next === '*') { blockComment = true; index += 1; continue; }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    else if (char === '}' && --depth === 0) {
      const implementation = source.slice(start, index + 1).replace(/^(async )?function [^(]+/, '$1function');
      return new Function('scope', `with (scope) { return (${implementation}); }`)(dependencies);
    }
  }
  assert.fail(`could not extract ${name}`);
}
function deferred() {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
}
// The phone posts
// its pane item ids so draft rows and durable queue rows share identity, and an open idle
// queue builder reloads its draft on a queue-draft echo or a queue-state delivery frame.
function createPhoneQueueReconcileHarness(overrides = {}) {
  const { createPrivateQueueActions } = require('../public/m/private-queue-actions');
  const lease = Object.freeze({ current: true });
  const pane = overrides.pane || {
    open: true,
    sessionId: 'session-a',
    saving: false,
    sending: false,
    editingIndex: -1,
    items: [],
    requestSeq: 0,
  };
  const state = { queueBuilder: pane, auth: { stepUpFresh: true } };
  const calls = [];
  const responses = overrides.responses || (() => ({ ok: true }));
  const queue = createPrivateQueueActions({
    getState: () => state,
    captureLease: () => lease,
    isLeaseCurrent: (candidate) => candidate === lease,
    needsStepUp: () => false,
    isOwnerIntent: () => false,
    withStepUp: async () => true,
    setAuthStepUpStale() {},
    setConnection() {},
    makeDraftPayload: (target) => ({ mode: target.mode || 'manual', items: target.items.map((item) => ({ ...item })) }),
    pendingEntries: (target) => target.items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => String(item.status || 'pending').toLowerCase() !== 'sent'),
    normalizeItem: (item, index) => ({ id: item?.id || `normalized-${index}`, text: item?.text || '', images: item?.images || [], status: item?.status || 'pending' }),
    itemText: (item) => item.text || '',
    setStatus() {},
    setBusy() {},
    render() {},
    api: async (path, options = {}) => {
      calls.push({ path, method: options.method, body: options.body });
      return responses(path, options);
    },
  });
  return { queue, pane, state, calls };
}
function createActualPhonePushHarness() {
  const { createPrivateStateScope } = require('../public/js/private-state-scope');
  const { createMobilePrivateStateRuntime } = require('../public/m/private-state-runtime');
  const { createMobilePrivateApi } = require('../public/m/private-api');
  const { createPrivatePushActions } = require('../public/m/private-push-actions');
  const deferred = () => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
  };
  let auth = { authenticated: true, source: 'device-token', isLoopback: false, deviceId: 'push-runtime-A', scopes: ['read', 'admin'] };
  let lease = null;
  let ready = false;
  const requests = [];
  const effects = [];
  const nativeCalls = [];
  const controllers = new Set();
  const backing = new Map();
  const window = { location: { origin: 'https://push-runtime.test' }, crypto: webcrypto,
    localStorage: { getItem: (key) => backing.get(key) ?? null, setItem: (key, value) => backing.set(key, String(value)), removeItem: (key) => backing.delete(key) } };
  const scopeError = () => Object.assign(new Error('private_scope_changed'), { code: 'private_scope_changed' });
  let heldRegistration = null;
  let heldTestJson = null;
  const subscription = {
    endpoint: 'https://push-runtime.test/subscription-A',
    toJSON() { return { endpoint: this.endpoint }; },
    async unsubscribe() { nativeCalls.push({ operation: 'unsubscribe', actor: auth.deviceId }); return true; },
  };
  const registration = {
    async update() {},
    addEventListener() {},
    pushManager: { async getSubscription() { nativeCalls.push({ operation: 'getSubscription', actor: auth.deviceId }); return subscription; } },
  };
  function response(body, heldJson = null) {
    const result = new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (heldJson) {
      const parse = result.json.bind(result);
      Object.defineProperty(result, 'json', { configurable: true, value: async () => {
        heldJson.started.resolve();
        await heldJson.release.promise;
        return parse();
      } });
    }
    return result;
  }
  const rawFetch = async (input, options = {}) => {
    const url = new URL(input, window.location.origin);
    if (url.pathname === '/api/auth/identity') return response({ ok: true, auth, manifest: { ok: true, instanceId: 'push-runtime-instance', identity: { instanceId: 'push-runtime-instance' } } });
    if (url.pathname === '/api/push/test') {
      requests.push({ path: url.pathname, method: options.method, actor: auth.deviceId, body: JSON.parse(options.body || '{}') });
      return response({ ok: true }, heldTestJson);
    }
    if (url.pathname === '/api/push/subscribe') {
      requests.push({ path: url.pathname, method: options.method, actor: auth.deviceId, body: JSON.parse(options.body || '{}') });
      return response({ ok: true });
    }
    if (url.pathname === '/api/push/settings') return response({ ok: true, settings: {}, subscriptions: [] });
    if (url.pathname === '/api/push/vapid-public-key') return response({ ok: true, public_key: 'AA' });
    throw new Error(`unexpected private API path ${url.pathname}`);
  };
  const runtime = createMobilePrivateStateRuntime({ window, principalAccess: { getRawFetch: () => rawFetch }, scopeFactory: createPrivateStateScope,
    onBlocked() { ready = false; } });
  const privateLeaseCurrent = (candidate) => ready && candidate === lease && runtime.isCurrent(candidate);
  const api = createMobilePrivateApi({ window, getFetch: () => rawFetch, getRawPrincipalFetch: () => rawFetch,
    getLease: () => lease, getRuntime: () => runtime, isReady: () => ready, privateLeaseCurrent,
    invalidate: (candidate) => { if (!candidate || candidate === lease) runtime.invalidate(); },
    privateScopeChangedError: scopeError, privateRequestControllers: controllers,
    responseErrorMessage: (body, fallback) => body?.error || fallback, parseRetryAfterMs: () => 0, handleMobileAuthError() {} });
  const state = { auth, push: { publicKey: 'AA', subscriptions: [], error: '' } };
  const actions = createPrivatePushActions({
    assertPhoneFeatureAvailable() {},
    captureLease: () => ready && privateLeaseCurrent(lease) ? lease : null,
    isLeaseCurrent: privateLeaseCurrent,
    privateScopeChangedError: scopeError,
    pushEligibilitySummary: () => ({ state: 'available' }), isDevice: () => true,
    pushActive: () => false, pushError: () => '', pushSupported: () => true, pushUnsupportedHelp: () => '',
    getNotification: () => ({ permission: 'granted' }), requestNotificationPermission: async () => 'granted',
    ensureMobileServiceWorker: async () => registration,
    getServiceWorker: () => ({ getRegistration: async () => {
      nativeCalls.push({ operation: 'getRegistration', actor: auth.deviceId });
      if (!heldRegistration) return registration;
      heldRegistration.started.resolve();
      return heldRegistration.release.promise;
    } }),
    getPushPublicKey: () => state.push.publicKey, b64urlToUint8Array: () => new Uint8Array([0]),
    api: (path, options) => api.request(path, options),
    loadPushState: async () => {
      await Promise.all([api.request('/api/push/settings'), api.request('/api/push/vapid-public-key')]);
      effects.push({ operation: 'loadPushState', actor: auth.deviceId });
    },
    refreshPhoneHealth: async () => { effects.push({ operation: 'refreshPhoneHealth', actor: auth.deviceId }); },
    readSettings: () => ({ include_preview: true, quiet_start: '21:00', quiet_end: '06:00' }),
    render: () => effects.push({ operation: 'render', actor: auth.deviceId }),
    toast: () => effects.push({ operation: 'toast', actor: auth.deviceId }),
    renderMore: () => effects.push({ operation: 'renderMore', actor: auth.deviceId }),
  });
  return {
    actions, api, effects, nativeCalls, privateLeaseCurrent, requests, registration, runtime, state,
    holdRegistration() { heldRegistration = { started: deferred(), release: deferred() }; return heldRegistration; },
    holdTestJson() { heldTestJson = { started: deferred(), release: deferred() }; return heldTestJson; },
    async prepare(deviceId) {
      if (runtime.snapshot().status === 'ready') {
        ready = false;
        runtime.invalidate();
      }
      auth = { ...auth, deviceId };
      lease = await runtime.prepare();
      ready = true;
      state.auth = auth;
      return lease;
    },
    close() { ready = false; runtime.invalidate(); },
  };
}
// ===================================================================
// Conditional Lead Apply — the PHONE physical-send boundary
// (the settled conditional protocol and the send-boundary census are recorded in
// an internal note).
//
// The composition is the REAL one end to end: the SHIPPED phoneModelRequest (extracted from
// public/m/app.js exactly as this file already extracts other shipped functions), the real
// CtmPrivateModelLifetime whose host.request is that adapter, the real private-queue-actions
// runMutation step-up machinery, and the real CTMMobilePrivateApi. Every private verification is the
// genuine scope verification over deterministic auth/me + manifest responses — no trusted-marker stub,
// no verifyCurrent-always-true, no copied guard. Only the snapshot invalidation is driven directly.
// ===================================================================
const PHONE_MODEL_OWNER = Object.freeze({
  ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'phone-thread-a', processGeneration: 0,
});
function createActualPhoneModelApplyHarness() {
  const { createPrivateStateScope } = require('../public/js/private-state-scope');
  const { createMobilePrivateStateRuntime } = require('../public/m/private-state-runtime');
  // The REAL private transport module: its `runPhoneModelRequest` is the shipped adapter the thin
  // app.js wrapper delegates to, and it is injected into that wrapper's scope below — never a copy.
  const privateApiModule = require('../public/m/private-api');
  const { createMobilePrivateApi } = privateApiModule;
  const { createPrivateQueueActions } = require('../public/m/private-queue-actions');
  const { createPrivateModelLifetime } = require('../public/js/private-model-lifetime');
  const backing = new Map();
  const window = {
    location: { origin: 'https://phone-model-apply.test' },
    crypto: webcrypto,
    localStorage: {
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, value) => backing.set(key, String(value)),
      removeItem: (key) => backing.delete(key),
    },
  };
  const scopeError = () => Object.assign(
    new Error('Private phone data is paused. Verify this phone and CTM identity, then retry.'),
    { code: 'private_scope_changed' },
  );
  // Every gate this harness hands out — the auth hold, the model-response hold and each genuine
  // confirmation — is TRACKED, so `close()` can release it unconditionally: a failed assertion must
  // never leave a pending operation promise, and `runtime.invalidate()` is not a substitute.
  const outstandingGates = new Set();
  const gate = () => {
    let release = null;
    let signal = null;
    const promise = new Promise((resolve) => { release = resolve; });
    promise.catch(() => {});
    const started = new Promise((resolve) => { signal = resolve; });
    const entry = { promise, started, release: null, signalStarted: () => signal() };
    entry.release = (value) => { outstandingGates.delete(entry); release(value); return entry.promise; };
    outstandingGates.add(entry);
    return entry;
  };
  let auth = { authenticated: true, source: 'device-token', isLoopback: false, deviceId: 'model-apply-A', scopes: ['read', 'admin'] };
  let lease = null;
  let ready = false;
  let modelReply = () => ({ status: 200, body: { ok: true, request: { id: 'r1', state: 'queued' } } });
  let modelReplyHold = null;
  // The conditional-Apply predicate is the ONLY test-controlled input: everything else is production.
  const modelPosts = [];
  const controllers = new Set();
  const invalidations = [];
  const authErrors = [];
  const stepUpStale = [];
  const connections = [];
  const confirmationRequests = [];
  const confirmationWaiters = [];
  let authHold = null;
  let ownerIntent = false;
  // The phone adapter's own entry into mobile api — the observation point the census names. The hold is
  // armed against THIS, never against a read count, so it cannot depend on how many genuine
  // verifications happened to run earlier.
  let mobileApiEntries = 0;
  const heldResponse = (body, held) => {
    const result = new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (!held) return result;
    const parse = result.json.bind(result);
    Object.defineProperty(result, 'json', {
      configurable: true,
      value: async () => { held.signalStarted(); await held.promise; return parse(); },
    });
    return result;
  };
  const rawFetch = async (input, init = {}) => {
    const url = new URL(input, window.location.origin);
    if (url.pathname === '/api/auth/identity') {
      const identity = { ok: true, auth,
        manifest: { ok: true, instanceId: 'model-apply-instance', identity: { instanceId: 'model-apply-instance' } } };
      if (authHold && mobileApiEntries >= authHold.afterEntries) {
        const held = authHold;
        authHold = null;
        return heldResponse(identity, held);
      }
      return heldResponse(identity, null);
    }
    if (url.pathname === '/api/sessions/s1/lead-model') {
      modelPosts.push({ path: url.pathname, method: init.method, init, body: JSON.parse(init.body || '{}') });
      const reply = modelReply(modelPosts.length);
      if (modelReplyHold) {
        const held = modelReplyHold;
        modelReplyHold = null;
        const response = new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } });
        const parse = response.json.bind(response);
        Object.defineProperty(response, 'json', { value: async () => { held.signalStarted(); await held.promise; return parse(); } });
        return response;
      }
      return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected private API path ${url.pathname}`);
  };
  const runtime = createMobilePrivateStateRuntime({
    window, principalAccess: { getRawFetch: () => rawFetch }, scopeFactory: createPrivateStateScope,
  });
  const privateLeaseCurrent = (candidate) => Boolean(ready && candidate === lease && runtime.isCurrent(candidate));
  const api = createMobilePrivateApi({
    window, getFetch: () => rawFetch, getRawPrincipalFetch: () => rawFetch,
    getLease: () => lease, getRuntime: () => runtime, isReady: () => ready, privateLeaseCurrent,
    invalidate: (candidate) => { invalidations.push(candidate); runtime.invalidate(); },
    privateRequestControllers: controllers, privateScopeChangedError: scopeError,
    responseErrorMessage: (body, fallback) => body?.message || body?.code || fallback,
    parseRetryAfterMs: () => 0, handleMobileAuthError: (error) => authErrors.push(error),
  });
  // A genuine confirmation request, gated explicitly: the test decides when each one resolves.
  const flushConfirmationWaiters = () => {
    const remaining = [];
    for (const waiter of confirmationWaiters) { if (waiter() !== true) remaining.push(waiter); }
    confirmationWaiters.length = 0;
    confirmationWaiters.push(...remaining);
  };
  const withStepUp = () => {
    const entry = gate();
    confirmationRequests.push(entry);
    flushConfirmationWaiters();
    return entry.promise;
  };
  const confirmationsReached = (count) => {
    if (confirmationRequests.length >= count) return Promise.resolve(confirmationRequests[count - 1]);
    return new Promise((resolve) => {
      confirmationWaiters.push(() => {
        if (confirmationRequests.length < count) return false;
        resolve(confirmationRequests[count - 1]);
        return true;
      });
    });
  };
  const queueActions = createPrivateQueueActions({
    getState: () => ({ queueBuilder: null }),
    captureLease: () => (privateLeaseCurrent(lease) ? lease : null),
    isLeaseCurrent: privateLeaseCurrent,
    privateScopeChangedError: scopeError,
    api: (path, options) => api.request(path, options),
    needsStepUp: () => false,
    // An owner session always confirms; an ordinary passkey write only when needsStepUp says so. The
    // step-up cases turn this on so the retry's SECOND confirmation is a real, gated one.
    isOwnerIntent: () => ownerIntent,
    withStepUp,
    setAuthStepUpStale: (candidate) => stepUpStale.push(candidate),
    setConnection: (candidate) => connections.push(candidate),
    responseErrorCode: (payload, fallback) => payload?.code || fallback,
  });
  const session = { id: 's1' };
  const host = {
    state: { token: '' },
    getPrivateAccess: () => runtime.modelAccess,
    fetch: rawFetch,
    session: (id) => (String(id) === 's1' ? session : null),
    agentOf: () => 'claude',
    repopulate: () => {},
  };
  const lifetime = createPrivateModelLifetime({
    getHost: () => host,
    getAccess: () => runtime.modelAccess,
    getHostVersion: () => 1,
    getFetch: () => rawFetch,
    // A LEGACY phone session: no typed local authority, so the freshly validated server tuple governs.
    getModelAuthority: () => null,
  });
  // Captured only once the genuine lease exists: `capture()` is how the lifetime binds an owner-scoped
  // context to the real private lease, so it must run after `prepare()`.
  let context = null;
  let view = null;
  const phoneModelRequest = extractMobileAppFunction('phoneModelRequest', {
    api: (path, options) => { mobileApiEntries += 1; return api.request(path, options); },
    privateScopeChangedError: scopeError,
    runQueueBuilderMutation: (action, config, options) => queueActions.runMutation(action, config, options),
    CTMMobilePrivateApi: privateApiModule,
  });
  assert.equal(typeof privateApiModule.runPhoneModelRequest, 'function',
    'the shipped module exports the real phone model-request adapter the wrapper delegates to');
  host.request = phoneModelRequest;
  const optionsBody = {
    ok: true, agent: 'claude', action_state: 'ready', intent_revision: 0, intent: null,
    expected_owner: { ...PHONE_MODEL_OWNER },
  };
  return {
    api, host, lifetime, modelPosts, controllers, invalidations, authErrors, stepUpStale, connections,
    privateLeaseCurrent,
    get context() { return context; },
    get view() { return view; },
    setModelReply(reply) { modelReply = reply; },
    holdModelResponse() { modelReplyHold = gate(); return modelReplyHold; },
    setOwnerIntent(value) { ownerIntent = value === true; },
    async prepare(deviceId) {
      runtime.invalidate();
      ready = false;
      auth = { ...auth, deviceId };
      lease = await runtime.prepare();
      ready = true;
      context = lifetime.capture('s1', 'claude');
      view = lifetime.createView(context);
      assert.ok(context && view, 'the real lifetime captured the prepared private owner');
      return lease;
    },
    // Hold the first genuine /api/auth/me read that happens AFTER the phone adapter entered mobile api:
    // life.request's own verification has already finished, so the only thing left before the wire is
    // mobile private-api's own verification boundary and then the snapshot gate.
    holdAuthAfterMobileApiEntry() { const held = gate(); held.afterEntries = 1; authHold = held; return held; },
    async acceptOptions() {
      const envelope = await lifetime.reads.consume(context, {
        name: 'leadOptions', view, start: () => ({ value: optionsBody }),
      });
      return lifetime.actions.snapshot(context, view, envelope);
    },
    send(snapshot, body = {}) {
      return lifetime.request(context, 'POST', '/api/sessions/s1/lead-model', {
        scope: 'session', model_id: 'sonnet', client_request_id: 'lm-phone-1',
        expected_owner: snapshot.owner, expected_intent_revision: snapshot.intentRevision, ...body,
      }, view, undefined, { beforeSend: () => lifetime.actions.current(snapshot) });
    },
    confirmationsReached,
    settled: (promise) => promise.then(() => 'settled', () => 'settled'),
    close() {
      ready = false;
      runtime.invalidate();
      authHold = null;
      modelReplyHold = null;
      for (const entry of [...outstandingGates]) entry.release(true);
      outstandingGates.clear();
    },
  };
}
test('phone app WS queue frames reload the open idle builder exactly once and never another session', async () => {
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  const dispatcher = source.slice(source.indexOf('function dispatchMobileWsMessage(msg)'));
  // Match the branch by its stable prefix: production appended `|| msg.type === 'owner-asks-merged'`
  // (public/m/app.js), and a future poke frame may be appended the same way. The opening
  // `sessions || sessions-changed || data-changed` clause is what this test pins.
  const start = dispatcher.indexOf("if (msg.type === 'sessions' || msg.type === 'sessions-changed' || msg.type === 'data-changed'");
  const queueStateAt = dispatcher.indexOf("if (msg.type === 'queue-state'");
  assert.ok(start >= 0 && queueStateAt > start, 'the dispatcher holds the data-changed and queue-state branches');
  assert.equal(
    /msg\.type === 'queue-state'/.test(dispatcher.slice(0, queueStateAt)),
    false,
    'no earlier branch claims a queue-state frame, so it cannot be swallowed',
  );
  const dataChangedBody = dispatcher.slice(start, dispatcher.indexOf('return;', start));
  assert.match(dataChangedBody, /msg\.resource === 'queue-draft'/);
  assert.doesNotMatch(dataChangedBody, /'queues'/, 'queue changes ride the queue-state frame, not data-changed');
  assert.match(dataChangedBody, /scheduleRefresh\(350\)/);

  // Run the real branch text against the real reloadIfIdle so the wiring and the idle guard
  // are exercised together, not merely asserted as source text.
  const branchText = dispatcher.slice(start, dispatcher.indexOf('\n', queueStateAt));
  const { queue, calls } = createPhoneQueueReconcileHarness({ responses: () => ({ mode: 'manual', items: [] }) });
  const refreshes = [];
  const dispatch = vm.runInNewContext(`(function (msg) {\n${branchText}\n})`, {
    privateQueueActions: queue,
    window: { ClientErrors: { tail: (tag) => (error) => { throw Object.assign(error, { tag }); } } },
    scheduleRefresh: (delay) => refreshes.push(delay),
    phoneModelPicker: { invalidateCatalog() {} },
  }, { filename: 'm/app.js#queue-frames' });
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  dispatch({ type: 'queue-state', sessionId: 'session-a' });
  await settle();
  assert.deepEqual(calls.map((call) => call.path), ['/api/queue-draft/session-a'], 'a queue-state frame for the open idle session reloads once');
  assert.deepEqual(refreshes, [], 'a queue-state frame is not routed through the generic refresh');

  dispatch({ type: 'queue-state', sessionId: 'session-other' });
  await settle();
  assert.equal(calls.length, 1, 'a queue-state frame for another session never reloads');

  dispatch({ type: 'data-changed', resource: 'queue-draft', id: 'session-a' });
  await settle();
  assert.equal(calls.length, 2, 'the draft echo still reloads its own session');
  assert.deepEqual(refreshes, [350], 'the draft echo keeps its generic refresh');

  dispatch({ type: 'data-changed', resource: 'queues', id: 'session-a' });
  await settle();
  assert.equal(calls.length, 2, 'a queues echo alone no longer drives the reload');
  assert.deepEqual(refreshes, [350, 350], 'the generic refresh is unchanged for every data-changed frame');
});
test('phone push permission completion cannot dispatch an A subscription through the prepared B lease', async () => {
  const { createPrivateStateScope } = require('../public/js/private-state-scope');
  const { createMobilePrivateStateRuntime } = require('../public/m/private-state-runtime');
  const { createMobilePrivateApi } = require('../public/m/private-api');
  const { createPrivatePushActions } = require('../public/m/private-push-actions');
  let auth = { authenticated: true, source: 'device-token', isLoopback: false, deviceId: 'push-device-A', scopes: ['read', 'admin'] };
  let lease;
  let ready = false;
  let releasePermission;
  let permissionEntered;
  const permissionStarted = new Promise((resolve) => { permissionEntered = resolve; });
  const permission = new Promise((resolve) => { releasePermission = resolve; });
  const requests = [];
  const effects = [];
  const backing = new Map();
  const win = { location: { origin: 'https://push-regression.test' }, crypto: webcrypto,
    localStorage: { getItem: (key) => backing.get(key) ?? null, setItem: (key, value) => backing.set(key, String(value)), removeItem: (key) => backing.delete(key) } };
  const rawFetch = async (input, options = {}) => {
    const url = new URL(input, win.location.origin);
    let body;
    if (url.pathname === '/api/auth/identity') body = { ok: true, auth, manifest: { ok: true, instanceId: 'push-regression-instance', identity: { instanceId: 'push-regression-instance' } } };
    else if (url.pathname === '/api/push/subscribe') { requests.push({ actor: auth.deviceId, method: options.method, body: JSON.parse(options.body) }); body = { ok: true }; }
    else throw new Error(`unexpected path ${url.pathname}`);
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const runtime = createMobilePrivateStateRuntime({ window: win, principalAccess: { getRawFetch: () => rawFetch }, scopeFactory: createPrivateStateScope,
    onBlocked() { ready = false; } });
  const scopeError = () => Object.assign(new Error('private_scope_changed'), { code: 'private_scope_changed' });
  const privateLeaseCurrent = (candidate) => ready && candidate === lease && runtime.isCurrent(candidate);
  const api = createMobilePrivateApi({ window: win, getFetch: () => rawFetch, getRawPrincipalFetch: () => rawFetch,
    getLease: () => lease, getRuntime: () => runtime, isReady: () => ready, privateLeaseCurrent,
    invalidate: () => runtime.invalidate(), privateScopeChangedError: scopeError, privateRequestControllers: new Set(),
    responseErrorMessage: (body, fallback) => body?.error || fallback, parseRetryAfterMs: () => 0, handleMobileAuthError() {} });
  const subscription = { endpoint: 'https://push-regression.test/subscription-started-by-A', toJSON() { return { endpoint: this.endpoint }; } };
  const registration = { pushManager: { getSubscription: async () => subscription } };
  const state = { auth, push: { publicKey: 'AA', subscriptions: [], error: '' } };
  const privatePushActions = createPrivatePushActions({
    assertPhoneFeatureAvailable() {},
    captureLease: () => ready && privateLeaseCurrent(lease) ? lease : null,
    isLeaseCurrent: privateLeaseCurrent,
    privateScopeChangedError: scopeError,
    pushEligibilitySummary: () => ({ state: 'available' }), isDevice: () => true,
    pushActive: () => false, pushError: () => '', pushSupported: () => true, pushUnsupportedHelp: () => '',
    getNotification: () => context.Notification, requestNotificationPermission: () => context.Notification.requestPermission(),
    ensureMobileServiceWorker: () => context.ensureMobileServiceWorker(), getServiceWorker: () => null,
    getPushPublicKey: () => state.push.publicKey, b64urlToUint8Array: (value) => new Uint8Array([value.length]),
    api: (url, options) => api.request(url, options),
    loadPushState: () => context.loadPushState(), refreshPhoneHealth: () => context.refreshPhoneHealth(),
    readSettings: () => ({}), render: () => context.render(), toast() {}, renderMore() {},
  });
  const context = { state, window: win, Notification: { permission: 'default', requestPermission() { permissionEntered(); return permission; } },
    assertPhoneFeatureAvailable() {}, pushEligibilitySummary: () => ({ state: 'available' }), pushSupported: () => true, pushUnsupportedHelp: () => '',
    ensureMobileServiceWorker: async () => registration,
    api: (url, options) => api.request(url, options),
    loadPushState: async () => { effects.push({ effect: 'loadPushState', actor: auth.deviceId }); return state.push; },
    refreshPhoneHealth: async () => effects.push({ effect: 'refreshPhoneHealth', actor: auth.deviceId }),
    render: () => effects.push({ effect: 'render', actor: auth.deviceId }),
    privateLeaseCurrent, privateScopeChangedError: scopeError,
    privatePushActions,
  };
  try {
    lease = await runtime.prepare();
    ready = true;
    const originalLease = lease;
    const enable = extractMobileAppFunction('enableNotifications', context);
    const enabling = enable();
    await permissionStarted;
    runtime.invalidate();
    ready = false;
    auth = { ...auth, deviceId: 'push-device-B' };
    lease = await runtime.prepare();
    ready = true;
    state.auth = auth;
    releasePermission('granted');
    await assert.rejects(enabling, (error) => error.code === 'private_scope_changed');
    assert.equal(runtime.isCurrent(originalLease), false);
    assert.equal(runtime.isCurrent(lease), true);
    assert.deepEqual(requests, [], 'retired A must not POST its subscription using B authority');
    assert.deepEqual(effects, [], 'retired A must not reload push state, refresh health, or render B');
  } finally {
    runtime.invalidate();
  }
});
test('phone push disable retired during native registration lookup cannot unsubscribe, DELETE, or update B', async () => {
  const fixture = createActualPhonePushHarness();
  try {
    const leaseA = await fixture.prepare('push-disable-A');
    const held = fixture.holdRegistration();
    const disablingA = fixture.actions.disableNotifications();
    await held.started.promise;
    const leaseB = await fixture.prepare('push-disable-B');
    held.release.resolve(fixture.registration);
    await assert.rejects(disablingA, (error) => error.code === 'private_scope_changed');

    assert.equal(fixture.privateLeaseCurrent(leaseA), false);
    assert.equal(fixture.privateLeaseCurrent(leaseB), true);
    assert.deepEqual(fixture.nativeCalls, [{ operation: 'getRegistration', actor: 'push-disable-A' }]);
    assert.deepEqual(fixture.requests, [], 'retired A cannot unsubscribe or issue DELETE under B');
    assert.deepEqual(fixture.effects, [], 'retired A cannot load push state, refresh health, or render B');

    await fixture.actions.disableNotifications();
    assert.equal(fixture.requests.length, 1);
    assert.deepEqual(fixture.requests[0], { path: '/api/push/subscribe', method: 'DELETE', actor: 'push-disable-B', body: { endpoint: 'https://push-runtime.test/subscription-A' } });
    assert.ok(fixture.nativeCalls.some((call) => call.operation === 'unsubscribe' && call.actor === 'push-disable-B'));
    assert.deepEqual(fixture.effects.map(({ operation, actor }) => [operation, actor]), [
      ['loadPushState', 'push-disable-B'], ['refreshPhoneHealth', 'push-disable-B'], ['render', 'push-disable-B'],
    ]);
  } finally { fixture.close(); }
});
test('phone push test API response after A retirement cannot toast, refresh health, or render B', async () => {
  const fixture = createActualPhonePushHarness();
  try {
    const leaseA = await fixture.prepare('push-test-A');
    const held = fixture.holdTestJson();
    const testingA = fixture.actions.sendTestNotification();
    await held.started.promise;
    assert.deepEqual(fixture.requests, [{ path: '/api/push/test', method: 'POST', actor: 'push-test-A', body: {} }]);

    const leaseB = await fixture.prepare('push-test-B');
    const stateB = structuredClone(fixture.state);
    held.release.resolve();
    await assert.rejects(testingA, (error) => error.code === 'private_scope_changed');

    assert.equal(fixture.privateLeaseCurrent(leaseA), false);
    assert.equal(fixture.privateLeaseCurrent(leaseB), true);
    assert.deepEqual(fixture.state, stateB, 'the late A response leaves B state unchanged');
    assert.deepEqual(fixture.effects, [], 'retired A cannot toast, refresh health, or render More for B');

    await fixture.actions.sendTestNotification();
    assert.deepEqual(fixture.requests.map(({ path, actor }) => [path, actor]), [
      ['/api/push/test', 'push-test-A'], ['/api/push/test', 'push-test-B'],
    ]);
    assert.deepEqual(fixture.effects, [
      { operation: 'toast', actor: 'push-test-B' },
      { operation: 'refreshPhoneHealth', actor: 'push-test-B' },
      { operation: 'renderMore', actor: 'push-test-B' },
    ], 'current B test still dispatches and updates only B UI');
  } finally { fixture.close(); }
});
test('phone push actions preserve current enable, subscribe, disable, and settings behavior', async () => {
  const { createPrivatePushActions } = require('../public/m/private-push-actions');
  const lease = Object.freeze({ principal: 'phone-A' });
  let currentLease = lease;
  let currentSubscription = { endpoint: 'https://push.test/existing', toJSON: () => ({ endpoint: 'https://push.test/existing' }), unsubscribe: async () => true };
  const requests = [];
  const effects = [];
  const registration = { pushManager: {
    getSubscription: async () => currentSubscription,
    subscribe: async (options) => { effects.push(['subscribe', options.applicationServerKey[0]]); return { endpoint: 'https://push.test/new', toJSON: () => ({ endpoint: 'https://push.test/new' }) }; },
  } };
  const actions = createPrivatePushActions({
    assertPhoneFeatureAvailable() {}, captureLease: () => currentLease, isLeaseCurrent: (candidate) => candidate === currentLease,
    pushEligibilitySummary: () => ({ state: 'available' }), isDevice: () => true, pushActive: () => false, pushError: () => '',
    pushSupported: () => true, pushUnsupportedHelp: () => '', getNotification: () => ({ permission: 'default' }),
    requestNotificationPermission: async () => 'granted', ensureMobileServiceWorker: async () => registration,
    getServiceWorker: () => ({ getRegistration: async () => registration }), getPushPublicKey: () => 'vapid-key',
    b64urlToUint8Array: () => new Uint8Array([7]), api: async (path, options) => { requests.push([path, options]); },
    loadPushState: async () => { effects.push(['load']); }, refreshPhoneHealth: async () => { effects.push(['health']); },
    readSettings: () => ({ include_preview: true, quiet_start: '21:00', quiet_end: '06:00' }),
    render: () => effects.push(['render']), toast() {}, renderMore() {},
  });

  await actions.enableNotifications();
  assert.equal(effects.some(([kind]) => kind === 'subscribe'), false, 'existing native subscription is reused');
  currentSubscription = null;
  await actions.enableNotifications();
  assert.equal(effects.some(([kind, key]) => kind === 'subscribe' && key === 7), true, 'a missing subscription is created with the decoded VAPID key');
  let unsubscribed = false;
  currentSubscription = { endpoint: 'https://push.test/new', unsubscribe: async () => { unsubscribed = true; return true; } };
  await actions.disableNotifications();
  assert.deepEqual(requests.map(([path, options]) => [path, options.method]), [
    ['/api/push/subscribe', 'POST'], ['/api/push/subscribe', 'POST'], ['/api/push/subscribe', 'DELETE'],
  ]);
  assert.equal(unsubscribed, true);
  assert.deepEqual(requests[2][1].body, { endpoint: 'https://push.test/new' });
  await actions.savePushSettings();
  assert.equal(requests[3][0], '/api/push/settings');
  assert.equal(requests[3][1].method, 'PUT');
  assert.deepEqual(requests[3][1].body, { include_preview: true, quiet_start: '21:00', quiet_end: '06:00' });
  assert.equal(effects.filter(([kind]) => kind === 'health').length, 4);
  assert.equal(effects.filter(([kind]) => kind === 'render').length, 4);
});
test('phone push save freezes its settings before API wait and retires before follow-on effects', async () => {
  const { createPrivatePushActions } = require('../public/m/private-push-actions');
  const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
  const leaseA = Object.freeze({ principal: 'phone-A' });
  const leaseB = Object.freeze({ principal: 'phone-B' });
  let currentLease = leaseA;
  const held = deferred();
  const started = deferred();
  const settings = { include_preview: true, quiet_start: '21:00', quiet_end: '06:00' };
  const requests = [];
  const effects = [];
  const actions = createPrivatePushActions({
    assertPhoneFeatureAvailable() {}, captureLease: () => currentLease, isLeaseCurrent: (candidate) => candidate === currentLease,
    privateScopeChangedError: () => Object.assign(new Error('private_scope_changed'), { code: 'private_scope_changed' }),
    readSettings: () => ({ ...settings }),
    api: async (path, options) => { requests.push([path, options.body]); started.resolve(); return held.promise; },
    refreshPhoneHealth: async () => { effects.push('health'); }, render: () => effects.push('render'),
    loadPushState: async () => { effects.push('load'); },
  });
  const saving = actions.savePushSettings();
  await started.promise;
  settings.include_preview = false;
  settings.quiet_start = 'later';
  currentLease = leaseB;
  held.resolve({ ok: true });
  await assert.rejects(saving, (error) => error.code === 'private_scope_changed');
  assert.deepEqual(requests, [['/api/push/settings', { include_preview: true, quiet_start: '21:00', quiet_end: '06:00' }]]);
  assert.deepEqual(effects, [], 'a retired save cannot reload push state, health, or render B');

  let captures = 0;
  const old = createPrivatePushActions({
    assertPhoneFeatureAvailable() {}, captureLease: () => { captures += 1; return leaseB; },
    isLeaseCurrent: (candidate) => candidate === leaseB,
    api: async () => { throw new Error('must not dispatch'); },
  });
  await assert.rejects(old.savePushSettings(leaseA), (error) => error.code === 'private_scope_changed');
  assert.equal(captures, 0, 'an explicit retired origin cannot be silently replaced with B');
});
test('phone session URL copy keeps its captured detail origin and input through native clipboard completion', async () => {
  const { createPrivateStateScope } = require('../public/js/private-state-scope');
  const { createMobilePrivateStateRuntime } = require('../public/m/private-state-runtime');
  const { webcrypto } = require('node:crypto');
  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
  };
  const authA = { authenticated: true, source: 'device-token', deviceId: 'clipboard-device-A', isLoopback: false, scopes: ['read'] };
  let auth = authA;
  const win = { location: { origin: 'https://clipboard-lifetime.test' }, crypto: webcrypto,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  const runtime = createMobilePrivateStateRuntime({ window: win, principalAccess: { getRawFetch: () => async (url) => ({
    ok: true, json: async () => url === '/api/auth/identity'
      ? { ok: true, auth, manifest: { ok: true, instanceId: 'clipboard-instance', identity: { instanceId: 'clipboard-instance' } } } : { auth },
  }) }, scopeFactory: createPrivateStateScope });
  let lease = await runtime.prepare();
  const cardA = { id: 'clipboard-session-A' };
  const cardB = { id: 'clipboard-session-B' };
  let input = { value: '', focusCalls: 0, selectCalls: 0, focus() { this.focusCalls += 1; }, select() { this.selectCalls += 1; } };
  let status = '';
  const effects = [];
  const held = deferred(), started = deferred();
  const state = { activeSession: cardA, detail: { sessionId: cardA.id }, sendMenu: { holdTimer: null } };
  const context = { state, window: { location: { href: 'https://clipboard-lifetime.test/m/?secret=drop#old' } }, URL,
    // copyTextToClipboard now writes through CtmClientPlatform.copyText (the one clipboard
    // writer), so the fixture supplies that seam instead of navigator.clipboard + a local copyTextFallback.
    // The stub records each write as ['native', …], resolves `started`, and returns the controllable `held`.
    CtmClientPlatform: { copyText(text) { effects.push(['native', text]); started.resolve(); return held.promise; } },
    setComposerStatus(text) { status = text; effects.push(['status', text]); }, hideSendMenu() { effects.push(['hide']); },
    composerElement(kind) { return kind === 'input' ? input : null; },
    get mobilePrivateLease() { return lease; }, privateLeaseCurrent: (candidate) => candidate === lease && runtime.isCurrent(candidate),
    detailWorkflowView: null,
  };
  context.captureDetailControlOrigin = extractMobileAppFunction('captureDetailControlOrigin', context);
  context.detailControlOriginCurrent = extractMobileAppFunction('detailControlOriginCurrent', context);
  context.sessionDeepLinkUrl = extractMobileAppFunction('sessionDeepLinkUrl', context);
  context.copyTextToClipboard = extractMobileAppFunction('copyTextToClipboard', context);
  context.copySessionUrlFromMenu = extractMobileAppFunction('copySessionUrlFromMenu', context);
  const leaseA = lease;
  context.detailWorkflowView = { lease, sessionId: cardA.id };
  const copying = context.copySessionUrlFromMenu();
  await started.promise;
  runtime.invalidate();
  auth = { ...authA, deviceId: 'clipboard-device-B' };
  lease = await runtime.prepare();
  state.activeSession = cardB;
  state.detail.sessionId = cardB.id;
  context.detailWorkflowView = { lease, sessionId: cardB.id };
  const bStatusBefore = status;
  held.reject(new Error('controlled native clipboard rejection'));
  await copying;
  assert.equal(runtime.isCurrent(leaseA), false);
  assert.equal(effects.filter(([kind]) => kind === 'native').length, 1,
    'a retired A rejection writes exactly once, through the one copyText writer — no fallback path remains');
  assert.equal(status, bStatusBefore, 'retired A cannot report copy status into B');
  assert.equal(input.focusCalls, 0, 'the retired write never steals B composer focus');
  assert.equal(input.selectCalls, 0);
  assert.deepEqual(effects.filter(([kind]) => kind === 'native'), [['native', 'https://clipboard-lifetime.test/m/#agent/clipboard-session-A']]);
  assert.equal(context.detailControlOriginCurrent(context.captureDetailControlOrigin(cardB)), true);

  const statusBeforeReopen = status;
  const heldSame = deferred(), startedSame = deferred();
  context.CtmClientPlatform.copyText = (text) => { effects.push(['native-same-view', text]); startedSame.resolve(); return heldSame.promise; };
  const sameViewCopy = context.copySessionUrlFromMenu();
  await startedSame.promise;
  const oldInput = input;
  context.detailWorkflowView = { lease, sessionId: cardB.id };
  input = { value: 'B replacement draft', focusCalls: 0, selectCalls: 0, focus() { this.focusCalls += 1; }, select() { this.selectCalls += 1; } };
  heldSame.reject(new Error('controlled same-lease native clipboard rejection'));
  await sameViewCopy;
  assert.equal(status, statusBeforeReopen, 'a same-session view replacement cannot publish into its replacement');
  assert.equal(oldInput.focusCalls, 0);
  assert.equal(input.focusCalls, 0, 'an input-node replacement prevents the old operation from touching its replacement');
  assert.equal(input.selectCalls, 0);
  assert.equal(effects.filter(([kind]) => kind === 'native-same-view').length, 1,
    'the same-lease replacement writes exactly once, through the one copyText writer');

  const currentInput = input;
  // copyText is the one writer. It never rejects for a browser refusal — it resolves
  // { ok:false, error } — so copyTextToClipboard turns that into the rejection its callers expect.
  context.CtmClientPlatform.copyText = async () => ({ ok: true });
  assert.equal(await context.copyTextToClipboard('native success'), true);
  context.CtmClientPlatform.copyText = async () => ({ ok: false, error: 'controlled writer refusal' });
  await assert.rejects(context.copyTextToClipboard('writer refusal'), /controlled writer refusal/);
  context.CtmClientPlatform.copyText = async () => ({ ok: true });
  assert.equal(await context.copyTextToClipboard('no native clipboard'), true);
  context.CtmClientPlatform.copyText = async () => { throw new Error('controlled writer failure'); };
  await assert.rejects(context.copyTextToClipboard('writer failure'), /controlled writer failure/);
  assert.equal(context.composerElement('input'), currentInput);
  runtime.invalidate();
});
test('principal preparation retry respects its deadline and ignores retired operations', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  let operation = {}, ready = false;
  const calls = [];
  const retry = createPreparationRetry({ getOperation: () => operation, isReady: () => ready,
    canRun: () => true, retry: () => { calls.push(operation); return Promise.resolve(false); } });
  retry.schedule(60000);
  t.mock.timers.tick(59999);
  assert.equal(calls.length, 0);
  t.mock.timers.tick(1);
  assert.equal(calls.length, 1);
  retry.schedule(50);
  operation = {};
  t.mock.timers.tick(50);
  assert.equal(calls.length, 1);
  retry.schedule(50);
  ready = true;
  t.mock.timers.tick(50);
  assert.equal(calls.length, 1);
  assert.equal(retry.isPending(), false);
});
test('principal preparation retry waits for wake without private consumers or duplicate timers', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const operation = {};
  let available = false, calls = 0;
  const retry = createPreparationRetry({ getOperation: () => operation, isReady: () => false,
    canRun: () => available, retry: () => { calls += 1; return Promise.resolve(false); } });
  retry.schedule(50);
  t.mock.timers.tick(50);
  assert.equal(calls, 0);
  assert.equal(retry.isPending(), true);
  available = true;
  retry.wake();
  retry.wake();
  t.mock.timers.tick(0);
  assert.equal(calls, 1);
  assert.equal(retry.isPending(), false);
  retry.schedule(50);
  retry.clear();
  t.mock.timers.tick(50);
  assert.equal(calls, 1);
});
test('phone conditional model Apply: freshness changing AFTER dispatch preserves a successful response and a typed conflict', async () => {
  for (const status of [200, 409]) {
    const harness = createActualPhoneModelApplyHarness();
    let hold = null;
    try {
      const lease = await harness.prepare('model-after-dispatch-' + status);
      if (status === 409) harness.setModelReply(() => ({ status: 409, body: { ok: false, code: 'model_revision_changed' } }));
      const snapshot = await harness.acceptOptions();
      hold = harness.holdModelResponse();
      const sending = harness.send(snapshot);
      assert.equal(await Promise.race([hold.started.then(() => 'entered'), harness.settled(sending)]), 'entered');
      assert.equal(harness.modelPosts.length, 1, 'the physical POST has already been sent');
      assert.equal(harness.lifetime.actions.invalidate(snapshot), true);
      hold.release(true);
      const result = await sending;
      assert.equal(result.status, status, 'a post-send freshness change never invents an unsent status');
      assert.equal(result.ok, status === 200);
      if (status === 409) assert.equal(result.body.code, 'model_revision_changed');
      assert.equal(harness.modelPosts.length, 1);
      assert.equal(harness.privateLeaseCurrent(lease), true);
      assert.equal(harness.controllers.size, 0);
    } finally { hold?.release(true); harness.close(); }
  }
});
test('phone conditional transport: supplied malformed predicates fail closed and an existing abort keeps priority', async () => {
  const harness = createActualPhoneModelApplyHarness();
  try {
    const lease = await harness.prepare('model-predicate-boundary');
    const path = '/api/sessions/s1/lead-model';
    // A SUPPLIED predicate is judged by its presence, never by its value: even a promise that resolves
    // to `true` is not the literal `true` this boundary requires, so it fails closed like the rest.
    const bad = [null, undefined, false, 'invalid', Promise.resolve(true), () => 1, () => { throw new Error('predicate failed'); }];
    for (const beforeSend of bad) {
      await assert.rejects(harness.api.request(path, { method: 'POST', body: {}, beforeSend }), (error) => error.code === 'model_action_snapshot_stale');
      const result = await harness.lifetime.request(harness.context, 'POST', path, {}, harness.view, undefined, { beforeSend });
      assert.equal(result.body.code, 'model_action_snapshot_stale');
    }
    assert.equal(harness.modelPosts.length, 0, 'no supplied invalid predicate reaches either physical transport');
    const abort = new AbortController();
    const reason = new Error('existing abort reason');
    abort.abort(reason);
    await assert.rejects(harness.api.request(path, { method: 'POST', body: {}, signal: abort.signal, beforeSend: () => false }), (error) => error === reason);
    assert.equal(harness.modelPosts.length, 0);
    assert.equal(harness.controllers.size, 0);
    assert.equal(harness.privateLeaseCurrent(lease), true);
    const ordinary = await harness.api.request(path, { method: 'POST', body: {} });
    assert.equal(ordinary.ok, true, 'an omitted predicate preserves ordinary transport');
    assert.equal(harness.modelPosts.length, 1);
  } finally { harness.close(); }
});
test('phone conditional model Apply: a snapshot invalidated during mobile private-api verification never POSTs', async () => {
  const harness = createActualPhoneModelApplyHarness();
  try {
    const lease = await harness.prepare('model-apply-stale');
    const snapshot = await harness.acceptOptions();
    assert.ok(snapshot, 'the real lifetime accepted this view\u2019s ready server snapshot');
    assert.equal(harness.lifetime.actions.current(snapshot), true, 'control: the snapshot is current');
    const hold = harness.holdAuthAfterMobileApiEntry();
    const sending = harness.send(snapshot);
    const enteredOrSettled = await Promise.race([hold.started.then(() => 'entered'), harness.settled(sending)]);
    assert.equal(enteredOrSettled, 'entered', 'the adapter is parked inside mobile private-api\u2019s OWN verification');
    assert.deepEqual(harness.modelPosts, [], 'nothing reached the wire yet');
    assert.equal(harness.lifetime.actions.invalidate(snapshot), true, 'invalidate the exact snapshot under the SAME lease and physical owner');
    hold.release(true);
    const result = await sending;
    assert.deepEqual(harness.modelPosts, [], 'a snapshot invalidated during the transport verification is never physically sent');
    assert.equal(result.ok, false);
    assert.equal(result.status, 0);
    assert.equal(result.body.code, 'model_action_snapshot_stale');
    assert.notEqual(result.privatePaused, true, 'a stale snapshot is a bounded local refusal, never a privacy pause');
    assert.equal(harness.controllers.size, 0, 'the request controller was cleaned up');
    assert.equal(harness.privateLeaseCurrent(lease), true, 'the genuine private lease is retained');
    assert.deepEqual(harness.invalidations, [], 'the refusal never invalidates the current private lease');
    assert.deepEqual(harness.authErrors, [], 'and never runs the mobile auth-error path');
  } finally { harness.close(); }
});
test('phone conditional model Apply: no invalidation sends exactly one POST and a clean RequestInit', async () => {
  const harness = createActualPhoneModelApplyHarness();
  try {
    const lease = await harness.prepare('model-apply-ok');
    const snapshot = await harness.acceptOptions();
    assert.ok(snapshot, 'the real lifetime accepted this view\u2019s ready server snapshot');
    const hold = harness.holdAuthAfterMobileApiEntry();
    const sending = harness.send(snapshot);
    assert.equal(await Promise.race([hold.started.then(() => 'entered'), harness.settled(sending)]), 'entered');
    hold.release(true);
    const result = await sending;
    assert.equal(result.ok, true, 'the unchanged snapshot completes');
    assert.equal(harness.modelPosts.length, 1, 'exactly one physical model POST');
    const post = harness.modelPosts[0];
    assert.equal(post.method, 'POST');
    assert.equal(Object.prototype.hasOwnProperty.call(post.init, 'beforeSend'), false, 'the private callback is stripped before RequestInit');
    assert.equal(post.init.headers['content-type'], 'application/json', 'ordinary headers survive');
    assert.equal(typeof post.init.body, 'string', 'the body is serialized JSON');
    assert.equal(JSON.parse(post.init.body).model_id, 'sonnet');
    assert.equal(post.init.signal?.aborted, false, 'the AbortSignal is intact');
    assert.equal(harness.controllers.size, 0, 'the request controller was cleaned up');
    assert.equal(harness.privateLeaseCurrent(lease), true);
  } finally { harness.close(); }
});
test('phone conditional model Apply: a 401 step_up_required is ONE plain refusal \u2014 no retry, no ceremony', async () => {
  const harness = createActualPhoneModelApplyHarness();
  try {
    const lease = await harness.prepare('model-apply-stepup');
    harness.setOwnerIntent(true);
    harness.setModelReply(() => ({ status: 401, body: { code: 'step_up_required', message: 'step_up_required' } }));
    const snapshot = await harness.acceptOptions();
    assert.ok(snapshot, 'the real lifetime accepted this view\u2019s ready server snapshot');
    const result = await harness.send(snapshot);
    assert.equal(harness.modelPosts.length, 1, 'exactly one physical POST \u2014 the passkey step-up retry was removed 12-01');
    assert.equal(result.ok, false, 'the refusal reaches the caller');
    assert.equal(harness.stepUpStale.length, 0, 'no step-up was ever requested');
    assert.equal(harness.controllers.size, 0, 'the request controller was cleaned up');
    assert.equal(harness.privateLeaseCurrent(lease), true, 'the valid lease is retained after the refusal');
    assert.deepEqual(harness.invalidations, []);
  } finally { harness.close(); }
});
test('phone conditional model Apply: one Apply is one physical POST carrying the captured conditional fields', async () => {
  const harness = createActualPhoneModelApplyHarness();
  try {
    await harness.prepare('model-apply-single');
    harness.setOwnerIntent(true);
    harness.setModelReply(() => ({ status: 200, body: { ok: true, request: { id: 'r1', state: 'queued' } } }));
    const snapshot = await harness.acceptOptions();
    assert.ok(snapshot, 'the real lifetime accepted this view\u2019s ready server snapshot');
    const result = await harness.send(snapshot);
    assert.equal(result.ok, true);
    assert.equal(harness.modelPosts.length, 1, 'one Apply is one physical POST \u2014 no confirmation pass, no retry');
    assert.equal(harness.stepUpStale.length, 0, 'the retired step-up path never runs');
    assert.deepEqual(harness.modelPosts[0].body.expected_owner, snapshot.owner,
      'the captured conditional owner is the one the wire carried');
    assert.equal(harness.modelPosts[0].body.expected_intent_revision, snapshot.intentRevision);
    assert.equal(harness.controllers.size, 0, 'every request controller was cleaned up');
  } finally { harness.close(); }
});
