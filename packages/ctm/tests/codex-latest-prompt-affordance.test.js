'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { extractFunctionSource } = require('./helpers/source-slice');
const rootPromptHistoryLifetime = require('../public/js/root-prompt-history-lifetime');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');
const runtime13Source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-13.js'), 'utf8')
  + fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-13-b.js'), 'utf8');

const html = readDashboardClientSource(path.join(__dirname, '..'));

test('Root prompt request context pins the original session and verifies its captured lease', async () => {
  const sessionA = { _id: 'same' };
  const sessionB = { _id: 'same' };
  let current = sessionA;
  let fetchCalls = 0;
  const storageValues = new Map();
  const storage = { getItem: key => storageValues.has(key) ? storageValues.get(key) : null,
    setItem: (key, value) => storageValues.set(key, String(value)), removeItem: key => storageValues.delete(key) };
  const owner = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'prompt-request-context-owner', ownerGeneration: 2 };
  const rawFetch = async url => url === '/api/auth/identity'
    ? { ok: true, status: 200, json: async () => ({ ok: true, auth: owner, manifest: { ok: true, instanceId: 'prompt-request-context-instance', identity: { instanceId: 'prompt-request-context-instance' } } }) }
    : { ok: true, status: 200, json: async () => ({ auth: owner }) };
  const win = { location: { origin: 'https://root-prompt-context.example' }, crypto: webcrypto, localStorage: storage,
    CTMNetReliability: { delayFor: () => 0 }, console, clearTimeout, setTimeout, AbortController };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: win,
    desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => rawFetch, isMutationBlocked: () => false },
    scopeApi: PrivateStateScope,
  });
  await runtime.prepare();
  const api = rootPromptHistoryLifetime.create({
    access: runtime.createAccessFacade(),
    sessions: { get: () => current },
    getToken: () => 'captured-token',
    fetch: async (url) => {
      fetchCalls++;
      assert.match(url, /token=captured-token/);
      return { ok: true, json: async () => ({ prompts: ['A'] }) };
    },
    AbortController,
  });
  const context = api.capture('same', sessionA);
  assert.ok(context);
  current = sessionB;
  assert.equal(await api.requestJSON(context, '/api/session/prompts'), null);
  assert.equal(fetchCalls, 0);
  assert.equal(context.controller.signal.aborted, false, 'a borrowed context remains owned until its origin retires');
  current = sessionA;
  runtime.invalidate();
  assert.equal(context.controller.signal.aborted, true);
  assert.equal(await api.requestJSON(context, '/api/session/prompts'), null);
  assert.equal(fetchCalls, 0, 'retired genuine Root authority prevents physical fetch');
});

test('Root prompt lifetime accepts an empty legacy token under a genuine prepared owner lease', async () => {
  const values = new Map();
  const storage = { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) };
  const owner = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'prompt-empty-token-owner', ownerGeneration: 1 };
  let reads = 0;
  const fetch = async url => {
    reads++;
    return url === '/api/auth/identity'
      ? { ok: true, status: 200, json: async () => ({ ok: true, auth: owner, manifest: { ok: true, instanceId: 'prompt-empty-token-instance', identity: { instanceId: 'prompt-empty-token-instance' } } }) }
      : { ok: true, status: 200, json: async () => ({ auth: owner }) };
  };
  const win = { location: { origin: 'https://root-prompt-test.example' }, crypto: webcrypto, localStorage: storage,
    CTMNetReliability: { delayFor: () => 0 }, console, clearTimeout, setTimeout, AbortController };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: win,
    desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => fetch, isMutationBlocked: () => false },
    scopeApi: PrivateStateScope,
  });
  await runtime.prepare();
  const session = { _id: 'prompt-empty-token-session' };
  const api = rootPromptHistoryLifetime.create({ access: runtime.createAccessFacade(), sessions: new Map([[session._id, session]]),
    getToken: () => '', fetch: async () => ({ ok: true, json: async () => ({ prompts: [] }) }), AbortController });
  const context = api.capture(session._id, session);
  assert.ok(context);
  assert.equal(context.token, '');
  assert.equal(await api.verify(context), true);
  assert.ok(reads >= 2);
  runtime.invalidate();
});

test('actual prompt consumers keep the chat adapter behind the prepared Root lease', async () => {
  const html = readDashboardClientSource(path.join(__dirname, '..'));
  const storageValues = new Map();
  const storage = {
    getItem(key) { return storageValues.has(key) ? storageValues.get(key) : null; },
    setItem(key, value) { storageValues.set(key, String(value)); },
    removeItem(key) { storageValues.delete(key); },
  };
  const owner = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'prompt-chat-gate-owner', ownerGeneration: 4 };
  const rawFetch = async url => url === '/api/auth/identity'
    ? { ok: true, status: 200, json: async () => ({ ok: true, auth: owner, manifest: { ok: true, instanceId: 'prompt-chat-gate-instance', identity: { instanceId: 'prompt-chat-gate-instance' } } }) }
    : { ok: true, status: 200, json: async () => ({ auth: owner }) };
  const win = { location: { origin: 'https://root-prompt-chat-gate.example' }, crypto: webcrypto, localStorage: storage,
    CTMNetReliability: { delayFor: () => 0 }, console, clearTimeout, setTimeout, AbortController };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: win,
    desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => rawFetch, isMutationBlocked: () => false },
    scopeApi: PrivateStateScope,
  });
  await runtime.prepare();
  win.CTMRootPrivateAccess = runtime.createAccessFacade();
  win.RootPromptHistoryLifetime = rootPromptHistoryLifetime;
  const session = { _id: 'prompt-chat-gate-session', container: { querySelector: () => null } };
  const sessions = new Map([[session._id, session]]);
  const lifetime = rootPromptHistoryLifetime.forWindow(win, { sessions, token: '' });
  const adapterCalls = [];
  let badgeCalls = 0;
  let navCapability = 'chat';
  win.MemdaSession = { updatePromptNav: id => adapterCalls.push(id) };
  const ctx = {
    window: win,
    state: { sessions, token: '' },
    Promise,
    _getRootPromptHistoryLifetime: () => lifetime,
    _clientAgentTypeForSession: () => 'memda',
    _clientAgentCaps: () => ({ promptNavigation: navCapability }),
    _captureRootPromptHistoryContext: (id, current) => lifetime.capture(id, current),
    promptNavUpdateBadge() { badgeCalls++; },
    hydratePromptNavForSession: null,
  };
  vm.runInNewContext(
    extractFunctionSource(html, 'scanPromptLines', { kind: 'function' }).text + '\n' +
    extractFunctionSource(html, 'hydratePromptNavForSession', { kind: 'function' }).text + '\n' +
    'this.scan = scanPromptLines; this.hydrate = hydratePromptNavForSession;',
    ctx,
  );

  await ctx.scan(session._id);
  await ctx.hydrate(session._id);
  assert.deepEqual(adapterCalls, [session._id, session._id]);

  runtime.invalidate();
  await ctx.scan(session._id);
  await ctx.hydrate(session._id);
  navCapability = 'none';
  await ctx.hydrate(session._id);
  assert.deepEqual(adapterCalls, [session._id, session._id]);
  assert.equal(badgeCalls, 0);
});

test('actual prompt scan releases owned contexts but retains a borrowed view context', async () => {
  const storageValues = new Map();
  const storage = { getItem: key => storageValues.has(key) ? storageValues.get(key) : null,
    setItem: (key, value) => storageValues.set(key, String(value)), removeItem: key => storageValues.delete(key) };
  const owner = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'prompt-owned-context-owner', ownerGeneration: 8 };
  const rawFetch = async url => url === '/api/auth/identity'
    ? { ok: true, status: 200, json: async () => ({ ok: true, auth: owner, manifest: { ok: true, instanceId: 'prompt-owned-context-instance', identity: { instanceId: 'prompt-owned-context-instance' } } }) }
    : { ok: true, status: 200, json: async () => ({ auth: owner }) };
  const win = { location: { origin: 'https://root-prompt-owned-context.example' }, crypto: webcrypto, localStorage: storage,
    CTMNetReliability: { delayFor: () => 0 }, console, clearTimeout, setTimeout, AbortController };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: win,
    desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => rawFetch, isMutationBlocked: () => false },
    scopeApi: PrivateStateScope,
  });
  await runtime.prepare();
  const sid = 'prompt-owned-context-session';
  const session = { _id: sid, promptLines: [], promptPreviews: [], promptNavIdx: -1 };
  const sessions = new Map([[sid, session]]);
  let transport = async () => ({ ok: true, status: 200, json: async () => ({ prompts: [{ role: 'user', text: 'Current prompt' }] }) });
  const controllers = [];
  class TrackedAbortController extends AbortController {
    constructor() { super(); controllers.push(this); }
  }
  const lifetime = rootPromptHistoryLifetime.create({ access: runtime.createAccessFacade(), sessions, getToken: () => '',
    fetch: (...args) => transport(...args), AbortController: TrackedAbortController });
  const ctx = {
    state: { sessions, token: '' }, lifetime, Promise, Array, String, Number, Date, URLSearchParams, console,
    _getRootPromptHistoryLifetime: () => lifetime,
    _promptScanCache: {},
    _promptScanCacheEntry: (previews, extra) => Object.assign({ previews, ts: Date.now() }, extra || {}),
    _extractPromptPreview: text => String(text || ''),
    _authoritativePromptPreviewsWithLiveTail: (_session, previews) => ({ previews, liveTail: [] }),
    _scanPromptLinesFromTerminal() {},
    promptNavUpdateBadge() {},
    renderSessionList() {},
    _promptNavApiLookup: () => ({ apiLookupId: sid, apiProjectEntry: '', cacheKey: sid + ':codex' }),
  };
  const scanSource = extractFunctionSource(html, '_scanPromptLinesFromAPI', { kind: 'function' }).text;
  const versionSource = extractFunctionSource(html, '_fetchPromptVersion', { kind: 'function' }).text;
  vm.runInNewContext(`${scanSource}\n${versionSource}\nthis.scanApi = _scanPromptLinesFromAPI; this.fetchVersion = _fetchPromptVersion;`, ctx);

  await ctx.scanApi(sid, '', sid, { noCache: true });
  assert.equal(controllers[0].signal.aborted, true, 'a direct API scan releases its internally captured controller after success');

  transport = async () => { throw new Error('controlled current HTTP failure'); };
  await ctx.scanApi(sid, '', sid, { noCache: true });
  assert.equal(controllers[1].signal.aborted, true, 'a direct API scan releases its internally captured controller after failure fallback');

  transport = async () => ({ ok: true, status: 200, json: async () => ({ prompts: [{ role: 'user', text: 'Borrowed prompt' }] }) });
  const borrowed = lifetime.capture(sid, session);
  await ctx.scanApi(sid, '', sid, { noCache: true, context: borrowed });
  assert.equal(borrowed.controller.signal.aborted, false, 'a borrowed view context remains live after the scan returns');
  lifetime.release(borrowed);
  assert.equal(borrowed.controller.signal.aborted, true);

  transport = async () => ({ ok: false, status: 503, json: async () => ({ error: 'prompt version unavailable' }) });
  await assert.rejects(ctx.fetchVersion(sid, session), /prompt version unavailable/);
  assert.equal(controllers[3].signal.aborted, true, 'an internally captured version context is released when HTTP validation throws');

  session._promptNavEmptyRetryTimer = 41;
  assert.equal(lifetime.scheduleSessionRetry(sid, session, 2500, () => {}), false);
  assert.equal(controllers.length, 4, 'a retry that finds an existing timer never captures an unused context');

  session._promptNavEmptyRetryTimer = null;
  const retryCallbacks = [];
  const retryContexts = [];
  const retryLifetime = rootPromptHistoryLifetime.create({ access: runtime.createAccessFacade(), sessions,
    getToken: () => '', fetch: (...args) => transport(...args), AbortController: TrackedAbortController,
    setTimeout: callback => { retryCallbacks.push(callback); return 7; }, clearTimeout() {} });
  assert.equal(retryLifetime.scheduleSessionRetry(sid, session, 2500, context => retryContexts.push(context)), true);
  assert.equal(session._promptNavEmptyRetryTimer, 7);
  await retryCallbacks[0]();
  assert.equal(retryContexts.length, 1);
  assert.equal(retryContexts[0].session, session);
  assert.equal(session._promptNavEmptyRetryTimer, null);
  assert.equal(controllers[4].signal.aborted, true, 'a completed retry detaches and aborts its owned context');
  runtime.invalidate();
});

test('queued latest-prompt metadata refresh cannot dispatch or finalize the same-id B session', async () => {
  const storageValues = new Map();
  const storage = { getItem: key => storageValues.has(key) ? storageValues.get(key) : null,
    setItem: (key, value) => storageValues.set(key, String(value)), removeItem: key => storageValues.delete(key) };
  let owner = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'queued-prompt-owner-A', ownerGeneration: 12 };
  let versionRequests = 0;
  const rawFetch = async url => {
    // The private scope reads auth + manifest in ONE atomic request.
    if (url === '/api/auth/identity') {
      return { ok: true, status: 200, json: async () => ({ ok: true, auth: owner,
        manifest: { ok: true, instanceId: 'queued-prompt-instance', identity: { instanceId: 'queued-prompt-instance' } } }) };
    }
    if (url === '/api/auth/me') return { ok: true, status: 200, json: async () => ({ auth: owner }) };
    if (url === '/api/session/prompt-version') {
      versionRequests++;
      return { ok: true, status: 200, json: async () => ({ lastPromptPreview: 'A private prompt', userPromptCount: 1 }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'queued-prompt-instance', identity: { instanceId: 'queued-prompt-instance' } }) };
  };
  const win = { location: { origin: 'https://root-queued-prompt.example' }, crypto: webcrypto, localStorage: storage,
    CTMNetReliability: { delayFor: () => 0 }, console, clearTimeout, setTimeout, AbortController };
  win.fetch = (...args) => rawFetch(...args);
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: win,
    desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => rawFetch, isMutationBlocked: () => false },
    scopeApi: PrivateStateScope,
  });
  await runtime.prepare();
  win.CTMRootPrivateAccess = runtime.createAccessFacade();
  win.RootPromptHistoryLifetime = rootPromptHistoryLifetime;
  const sid = 'queued-prompt-same-id';
  const sessions = new Map();
  const state = { sessions, token: '', activeTab: sid };
  const lifetime = rootPromptHistoryLifetime.forWindow(win, state);
  const sessionA = { _id: sid, promptPreviews: ['local A prompt'], promptLines: [-1], _codexLatestPromptRefreshAt: 0 };
  let aRefreshRecord = null;
  let resolveAFinalizer;
  const aFinalized = new Promise(resolve => { resolveAFinalizer = resolve; });
  Object.defineProperty(sessionA, '_codexLatestPromptRefreshInFlight', {
    configurable: true,
    get: () => aRefreshRecord,
    set: value => { aRefreshRecord = value; if (value === false) resolveAFinalizer(); },
  });
  sessions.set(sid, sessionA);
  const calls = [];
  const ctx = {
    state, window: win, Date, Number, Math, String, Array, Promise, URLSearchParams, console,
    CODEX_LATEST_PROMPT_REVALIDATE_MS: 1000,
    _getRootPromptHistoryLifetime: () => lifetime,
    _captureRootPromptHistoryContext: (id, session) => lifetime.capture(id, session),
    _isClientCodexSession: () => true,
    _isClientClaudeSession: () => false,
    _promptScanCacheForSession: () => null,
    _promptNavApiLookup: id => ({ apiLookupId: id, apiProjectEntry: '' }),
    _normalizePromptVersionPreview: value => String(value || '').trim(),
    _latestPromptPreviewForCodexAffordance: session => session.promptPreviews[0] || '',
    _stampPromptCacheVersion: () => calls.push('stamp'),
    _scanPromptLinesFromAPI: async () => calls.push('scan'),
    _scheduleCodexTerminalAffordanceUpdate: () => calls.push('update'),
  };
  vm.runInNewContext(
    extractFunctionSource(html, '_fetchPromptVersion', { kind: 'function' }).text + '\n' +
    extractFunctionSource(runtime13Source, '_scheduleCodexLatestPromptMetadataRefresh', { kind: 'function' }).text + '\n' +
    'this.schedule = _scheduleCodexLatestPromptMetadataRefresh;',
    ctx,
  );

  ctx.schedule(sessionA, 'test');
  const contextA = sessionA._codexLatestPromptRefreshInFlight.context;
  assert.equal(contextA.session, sessionA);
  runtime.invalidate();
  owner = { ...owner, ownerSessionId: 'queued-prompt-owner-B', ownerGeneration: 13 };
  await runtime.prepare();
  const bRecord = { owner: 'B' };
  const sessionB = { _id: sid, promptPreviews: ['local B prompt'], promptLines: [-1], _codexLatestPromptRefreshInFlight: bRecord };
  sessions.set(sid, sessionB);
  await aFinalized;

  assert.equal(contextA.controller.signal.aborted, true);
  assert.equal(versionRequests, 0, 'retired A microtask does not issue a prompt-version request');
  assert.deepEqual(calls, []);
  assert.equal(sessionA._codexLatestPromptRefreshInFlight, false);
  assert.equal(sessionB._codexLatestPromptRefreshInFlight, bRecord, 'A finalizer cannot clear B in-flight ownership');
  runtime.invalidate();
});

test('actual Root prompt callbacks release on timer and focus throws and cannot steal focus from a reopened view', async () => {
  const storageValues = new Map();
  const storage = { getItem: key => storageValues.has(key) ? storageValues.get(key) : null,
    setItem: (key, value) => storageValues.set(key, String(value)), removeItem: key => storageValues.delete(key) };
  const owner = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'prompt-callback-owner', ownerGeneration: 22 };
  const rawFetch = async url => url === '/api/auth/identity'
    ? { ok: true, status: 200, json: async () => ({ ok: true, auth: owner, manifest: { ok: true, instanceId: 'prompt-callback-instance', identity: { instanceId: 'prompt-callback-instance' } } }) }
    : { ok: true, status: 200, json: async () => ({ auth: owner }) };
  const timers = new Map();
  const canceledTimers = new Set();
  let nextTimer = 1;
  const docListeners = new Map();
  const doc = {
    addEventListener(type, listener) { docListeners.set(type, listener); },
    removeEventListener(type, listener) { if (docListeners.get(type) === listener) docListeners.delete(type); },
    createElement: () => ({ addEventListener() {}, contains() { return false; }, className: '', isConnected: true, remove() {
      this.isConnected = false;
      if (nav.list === this) nav.list = null;
    } }),
  };
  const win = { location: { origin: 'https://root-prompt-callback.example' }, crypto: webcrypto, localStorage: storage, document: doc,
    CTMNetReliability: { delayFor: () => 0 }, console, clearTimeout, setTimeout, AbortController };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: win,
    desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => rawFetch, isMutationBlocked: () => false },
    scopeApi: PrivateStateScope,
  });
  await runtime.prepare();
  const sid = 'prompt-callback-session';
  const nav = {
    list: null,
    querySelector(selector) { return selector === '.prompt-nav-list' ? this.list : null; },
    appendChild(list) { this.list = list; list.isConnected = true; },
  };
  const session = { _id: sid, container: { querySelector: () => nav }, _promptNavEmptyRetryTimer: null };
  const sessions = new Map([[sid, session]]);
  class TrackedAbortController extends AbortController {
    constructor() { super(); controllers.push(this); }
  }
  const controllers = [];
  const lifetime = rootPromptHistoryLifetime.create({ access: runtime.createAccessFacade(), sessions, getToken: () => '', fetch: rawFetch,
    AbortController: TrackedAbortController, document: doc,
    setTimeout(callback) { const timer = nextTimer++; timers.set(timer, callback); return timer; },
    clearTimeout(timer) { canceledTimers.add(timer); },
  });

  const throwingTimers = rootPromptHistoryLifetime.create({ access: runtime.createAccessFacade(), sessions, getToken: () => '', fetch: rawFetch,
    AbortController: TrackedAbortController, setTimeout() { throw new Error('controlled retry timer failure'); } });
  assert.throws(() => throwingTimers.scheduleSessionRetry(sid, session, 2500, () => {}), /controlled retry timer failure/);
  assert.equal(controllers[0].signal.aborted, true, 'timer scheduling failure releases its newly captured context');

  const deferredContext = lifetime.capture(sid, session);
  const deferredList = doc.createElement('div');
  deferredList.className = 'prompt-nav-list';
  const deferredView = lifetime.createView(deferredContext, deferredList, nav);
  lifetime.own(deferredContext, deferredView.dispose);
  nav.appendChild(deferredList);
  lifetime.installOutsideClose(deferredView, () => true, () => {});
  const deferredInstallTimer = [...timers.keys()].at(-1);
  assert.equal(lifetime.retireSession(sid, session), true);
  await timers.get(deferredInstallTimer)();
  assert.equal(docListeners.has('mousedown'), false, 'retired deferred installation cannot attach mousedown');
  assert.equal(docListeners.has('click'), false, 'retired deferred installation cannot attach click');
  assert.equal(deferredContext.controller.signal.aborted, true);

  const callbackContext = lifetime.capture(sid, session);
  const firstList = doc.createElement('div');
  firstList.className = 'prompt-nav-list';
  const firstView = lifetime.createView(callbackContext, firstList, nav);
  lifetime.own(callbackContext, firstView.dispose);
  nav.appendChild(firstList);
  lifetime.installOutsideClose(firstView, () => { throw new Error('controlled shouldFocus failure'); }, () => {});
  const installTimer = [...timers.keys()].at(-1);
  await timers.get(installTimer)();
  await assert.rejects(docListeners.get('mousedown')({ target: {} }), /controlled shouldFocus failure/);
  assert.equal(callbackContext.controller.signal.aborted, true, 'shouldFocus rejection releases the original view context');

  const focusContext = lifetime.capture(sid, session);
  const focusList = doc.createElement('div');
  focusList.className = 'prompt-nav-list';
  const focusView = lifetime.createView(focusContext, focusList, nav);
  lifetime.own(focusContext, focusView.dispose);
  nav.appendChild(focusList);
  lifetime.installOutsideClose(focusView, () => true, () => {});
  const nextInstallTimer = [...timers.keys()].find(timer => !canceledTimers.has(timer) && timer !== installTimer);
  await timers.get(nextInstallTimer)();
  await docListeners.get('mousedown')({ target: {} });
  const focusTimer = [...timers.keys()].find(timer => timer > nextInstallTimer);
  const reopened = await lifetime.openDropdown(sid, session);
  assert.ok(reopened?.view, 'the same-session menu can reopen while the old delayed focus is pending');
  await timers.get(focusTimer)();
  assert.equal(nav.list, reopened.list);
  assert.equal(focusContext.controller.signal.aborted, true, 'reopening detaches the old delayed-focus context');

  const throwingFocusContext = lifetime.capture(sid, session);
  reopened.view.dispose();
  lifetime.release(reopened.context);
  const throwingFocusList = doc.createElement('div');
  throwingFocusList.className = 'prompt-nav-list';
  const throwingFocusView = lifetime.createView(throwingFocusContext, throwingFocusList, nav);
  lifetime.own(throwingFocusContext, throwingFocusView.dispose);
  nav.appendChild(throwingFocusList);
  lifetime.installOutsideClose(throwingFocusView, () => true, () => { throw new Error('controlled focus failure'); });
  const lastInstallTimer = [...timers.keys()].at(-1);
  await timers.get(lastInstallTimer)();
  await docListeners.get('mousedown')({ target: {} });
  const lastFocusTimer = [...timers.keys()].at(-1);
  await assert.rejects(timers.get(lastFocusTimer)(), /controlled focus failure/);
  assert.equal(throwingFocusContext.controller.signal.aborted, true, 'focus rejection releases the original view context');
  runtime.invalidate();
});

test('actual prompt renderer blocks a retired retry, queued batch, and item navigation from reaching same-id B', async () => {
  const storageValues = new Map();
  const storage = { getItem: key => storageValues.has(key) ? storageValues.get(key) : null,
    setItem: (key, value) => storageValues.set(key, String(value)), removeItem: key => storageValues.delete(key) };
  const owner = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'prompt-render-owner', ownerGeneration: 31 };
  const rawFetch = async url => url === '/api/auth/identity'
    ? { ok: true, status: 200, json: async () => ({ ok: true, auth: owner, manifest: { ok: true, instanceId: 'prompt-render-instance', identity: { instanceId: 'prompt-render-instance' } } }) }
    : { ok: true, status: 200, json: async () => ({ auth: owner }) };
  const timers = new Map();
  const rafs = new Map();
  const canceledTimers = new Set();
  let nextId = 1;
  const makeNode = () => ({
    children: [], className: '', style: {}, isConnected: true, textContent: '',
    addEventListener() {},
    replaceChildren(...children) { this.children = []; for (const child of children) this.appendChild(child); },
    appendChild(child) {
      if (child.isFragment) { for (const entry of child.children) this.appendChild(entry); return child; }
      child.parentNode = this; this.children.push(child); return child;
    },
    remove() { this.isConnected = false; if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); },
  });
  const doc = { createElement: makeNode, createDocumentFragment() { const node = makeNode(); node.isFragment = true; return node; } };
  const win = { location: { origin: 'https://root-prompt-render.example' }, crypto: webcrypto, localStorage: storage, document: doc,
    CTMNetReliability: { delayFor: () => 0 }, console, clearTimeout, setTimeout, AbortController };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: win,
    desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => rawFetch, isMutationBlocked: () => false },
    scopeApi: PrivateStateScope,
  });
  await runtime.prepare();
  const sid = 'prompt-render-same-id';
  const nav = { querySelector: () => null };
  const sessionA = { _id: sid, promptLines: [1, 2, 3], promptPreviews: ['older A', 'middle A', 'latest A'], promptNavIdx: -1,
    term: { buffer: { active: { getLine: () => null } }, scrollToLine() { scrollCalls++; } },
    writer: { followMode: true, _userScrollLocked: false } };
  const sessions = new Map([[sid, sessionA]]);
  const controllers = [];
  class TrackedAbortController extends AbortController {
    constructor() { super(); controllers.push(this); }
  }
  const lifetime = rootPromptHistoryLifetime.create({ access: runtime.createAccessFacade(), sessions, getToken: () => '', fetch: rawFetch,
    AbortController: TrackedAbortController, document: doc,
    setTimeout(callback) { const id = nextId++; timers.set(id, callback); return id; },
    clearTimeout(id) { canceledTimers.add(id); },
    requestAnimationFrame(callback) { const id = nextId++; rafs.set(id, callback); return id; },
    cancelAnimationFrame(id) { canceledTimers.add(id); },
  });
  const list = makeNode();
  list.className = 'prompt-nav-list';
  const renderContext = lifetime.capture(sid, sessionA);
  const view = lifetime.createView(renderContext, list, nav);
  lifetime.own(renderContext, view.dispose);
  let cacheApplications = 0;
  let deferredMutations = 0;
  let deferredGoToPrompt = null;
  let scrollCalls = 0;
  let repaintCalls = 0;
  let badgeCalls = 0;
  const ctx = {
    state: { sessions }, document: doc, Array, Math, String, PROMPT_NAV_RENDER_BATCH: 1,
    _getRootPromptHistoryLifetime: () => lifetime,
    _isLatestPromptIndex: () => false,
    _applyPromptCache: () => { cacheApplications++; },
    _deferTerminalMutationForRenderController: (_session, _reason, callback) => {
      deferredMutations++;
      deferredGoToPrompt = callback;
      return true;
    },
    _repaintTerminalViewport: () => { repaintCalls++; }, promptNavUpdateBadge: () => { badgeCalls++; },
  };
  vm.runInNewContext(`${extractFunctionSource(html, '_renderPromptNavList', { kind: 'function' }).text}\nthis.render = _renderPromptNavList;`, ctx);
  ctx.render(sid, list);
  assert.equal(list.children.length, 1);
  const oldItemClick = list.children[0].onclick;
  assert.equal(typeof oldItemClick, 'function');
  const appendFrame = [...rafs.keys()][0];
  oldItemClick();
  assert.equal(cacheApplications, 1);
  assert.equal(deferredMutations, 1);
  assert.equal(typeof deferredGoToPrompt, 'function');

  let retries = 0;
  assert.equal(lifetime.scheduleSessionRetry(sid, sessionA, 2500, () => { retries++; }), true);
  const retryId = sessionA._promptNavEmptyRetryTimer;
  const retryController = controllers.at(-1);
  const retryCallback = timers.get(retryId);
  const bSession = { _id: sid, promptLines: [], promptPreviews: ['local B'], promptNavIdx: -1 };
  assert.equal(lifetime.retireSession(sid, sessionA), true);
  sessions.set(sid, bSession);

  await retryCallback();
  rafs.get(appendFrame)();
  oldItemClick();
  deferredGoToPrompt();

  assert.equal(canceledTimers.has(retryId), true);
  assert.equal(sessionA._promptNavEmptyRetryTimer, null);
  assert.equal(retryController.signal.aborted, true);
  assert.equal(retries, 0, 'a queued retired empty retry cannot dispatch its scan');
  assert.equal(list.children.length, 1, 'a queued retired RAF batch cannot append more A items');
  assert.equal(cacheApplications, 1, 'only the pre-retirement item click may apply prompt cache');
  assert.equal(deferredMutations, 1, 'only the pre-retirement item click may enqueue terminal navigation');
  assert.equal(scrollCalls, 0, 'the already-deferred goToPrompt continuation cannot navigate A or B');
  assert.equal(repaintCalls, 0);
  assert.equal(badgeCalls, 0);
  assert.equal(sessionA.promptNavIdx, -1);
  assert.equal(sessionA.writer.followMode, true);
  assert.equal(sessionA.writer._userScrollLocked, false);
  assert.deepEqual(bSession.promptPreviews, ['local B']);
  runtime.invalidate();
});


function classList() {
  const values = new Set();
  return {
    values,
    add(name) { values.add(name); },
    remove(name) { values.delete(name); },
    toggle(name, force) {
      if (force) values.add(name);
      else values.delete(name);
      return values.has(name);
    },
    contains(name) { return values.has(name); },
  };
}

function fakeChip() {
  return {
    classList: classList(),
    disabled: false,
    title: '',
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
  };
}

test('Codex affordance refreshes latest prompt metadata while the current-prompt chip owns top display', () => {
  const promptChip = fakeChip();
  const promptText = { textContent: '', title: '' };
  const bottomChip = fakeChip();
  const layer = {
    classList: classList(),
    querySelector(sel) {
      if (sel === '.codex-last-prompt-chip') return promptChip;
      if (sel === '.codex-last-prompt-text') return promptText;
      if (sel === '.codex-jump-bottom-chip') return bottomChip;
      return null;
    },
  };
  const refreshCalls = [];
  const currentPromptCalls = [];
  const ctx = {
    state: { activeTab: 's1', sessions: new Map() },
    Number,
    Array,
    String,
    _promptScanCacheForSession: () => null,
    _codexTerminalAffordancesEnabled: () => true,
    _hideCodexTerminalAffordance: () => {},
    _ensureCodexTerminalAffordanceLayer: () => layer,
    _terminalTailPresentationForSession: () => ({
      visible: true,
      disabled: false,
      label: 'Jump to bottom',
      action: 'scroll-local',
      title: 'Show the newest output already loaded in this terminal.',
      readiness: { state: 'local-scrollback', localRowsBehind: 20 },
    }),
    _isAtTerminalFollowBottom: () => false,
    isSessionVisibleInSplit: () => false,
    _updateTerminalCurrentPromptChip: (id) => currentPromptCalls.push(id),
    _scheduleCodexLatestPromptMetadataRefresh: (s, reason) => refreshCalls.push({ id: s._id, reason }),
  };
  vm.runInNewContext(
    extractFunctionSource(html, '_latestPromptPreviewForCodexAffordance', { kind: 'function' }).text + '\n'
    + extractFunctionSource(html, '_latestPromptLineForCodexAffordance', { kind: 'function' }).text + '\n'
    + extractFunctionSource(html, '_updateCodexTerminalAffordance', { kind: 'function' }).text + '\n'
    + 'this._update = _updateCodexTerminalAffordance;',
    ctx,
  );

  const session = {
    _id: 's1',
    promptPreviews: ['old prompt', 'new authoritative prompt'],
    promptLines: [12, -1],
    term: { buffer: { active: { baseY: 20, getLine: () => null } } },
    container: {},
  };
  ctx._update(session, 'test');

  assert.equal(layer.classList.contains('visible'), true);
  assert.equal(bottomChip.classList.contains('visible'), true);
  assert.equal(promptChip.classList.contains('visible'), false);
  assert.equal(promptChip.disabled, true);
  assert.equal(promptChip.attrs['aria-disabled'], 'true');
  assert.equal(promptChip.title, 'Latest prompt is shown by the current prompt chip');
  assert.equal(promptText.textContent, 'new authoritative prompt');
  assert.deepEqual(currentPromptCalls, ['s1']);
  assert.deepEqual(refreshCalls, [{ id: 's1', reason: 'test' }]);
});

test('Codex latest-prompt refresh asks prompt APIs when server latest differs from local cache', async () => {
  const calls = [];
  const storageValues = new Map();
  const storage = { getItem: key => storageValues.has(key) ? storageValues.get(key) : null,
    setItem: (key, value) => storageValues.set(key, String(value)), removeItem: key => storageValues.delete(key) };
  const owner = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'prompt-positive-owner', ownerGeneration: 44 };
  const rawFetch = async url => url === '/api/auth/identity'
    ? { ok: true, status: 200, json: async () => ({ ok: true, auth: owner, manifest: { ok: true, instanceId: 'prompt-positive-instance', identity: { instanceId: 'prompt-positive-instance' } } }) }
    : { ok: true, status: 200, json: async () => ({ auth: owner }) };
  let versionRequests = 0;
  const promptFetch = async url => {
    assert.equal(new URL(url, 'https://root-prompt-positive.example').pathname, '/api/session/prompt-version');
    versionRequests++;
    return { ok: true, status: 200, json: async () => ({ lastPromptPreview: 'new prompt', userPromptCount: 2, promptFingerprint: 'fp' }) };
  };
  const win = { location: { origin: 'https://root-prompt-positive.example' }, crypto: webcrypto, localStorage: storage,
    CTMNetReliability: { delayFor: () => 0 }, console, clearTimeout, setTimeout, AbortController, fetch: promptFetch };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: win,
    desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => rawFetch, isMutationBlocked: () => false },
    scopeApi: PrivateStateScope,
  });
  await runtime.prepare();
  win.CTMRootPrivateAccess = runtime.createAccessFacade();
  win.RootPromptHistoryLifetime = rootPromptHistoryLifetime;
  const sid = 's1';
  const session = { _id: sid, promptPreviews: ['old prompt'], promptLines: [-1], _codexLatestPromptRefreshAt: 0 };
  const sessions = new Map([[sid, session]]);
  const state = { sessions, token: '' };
  const lifetime = rootPromptHistoryLifetime.forWindow(win, state);
  const cache = { versionCheckedAt: 0, previews: ['old prompt'] };
  let refreshRecord = null;
  let resolveFinalized;
  const finalized = new Promise(resolve => { resolveFinalized = resolve; });
  Object.defineProperty(session, '_codexLatestPromptRefreshInFlight', {
    configurable: true,
    get: () => refreshRecord,
    set: value => { refreshRecord = value; if (value === false) resolveFinalized(); },
  });
  let capturedContext = null;
  const ctx = {
    state, window: win,
    Date: { now: () => 10_000 },
    Number,
    Math,
    String,
    Array,
    Promise,
    console,
    CODEX_LATEST_PROMPT_REVALIDATE_MS: 5000,
    _isClientCodexSession: () => true,
    _isClientClaudeSession: () => false,
    _getRootPromptHistoryLifetime: () => lifetime,
    _captureRootPromptHistoryContext: (id, current) => lifetime.capture(id, current),
    _promptScanCacheForSession: () => cache,
    _promptNavApiLookup: () => ({ apiLookupId: sid, apiProjectEntry: '' }),
    _normalizePromptVersionPreview: (text) => String(text || '').replace(/\s+/g, ' ').trim(),
    _stampPromptCacheVersion: () => calls.push(['stamp']),
    _scanPromptLinesFromAPI: async (id, project, apiId, opts) => {
      calls.push(['scan', id, project, apiId, opts && opts.noCache, opts && opts.context === capturedContext]);
    },
    _scheduleCodexTerminalAffordanceUpdate: (s, reason) => calls.push(['update', s._id, reason]),
  };
  vm.runInNewContext(
    extractFunctionSource(html, '_fetchPromptVersion', { kind: 'function' }).text + '\n'
    + extractFunctionSource(runtime13Source, '_latestPromptPreviewForCodexAffordance', { kind: 'function' }).text + '\n'
    + extractFunctionSource(runtime13Source, '_scheduleCodexLatestPromptMetadataRefresh', { kind: 'function' }).text + '\n'
    + 'this._schedule = _scheduleCodexLatestPromptMetadataRefresh;',
    ctx,
  );

  ctx._schedule(session, 'test');
  capturedContext = session._codexLatestPromptRefreshInFlight.context;
  assert.equal(capturedContext.session, session);
  await finalized;

  assert.deepEqual(calls, [
    ['stamp'],
    ['scan', 's1', '', 's1', true, true],
    ['update', 's1', 'latest-prompt-refresh'],
  ]);
  assert.equal(versionRequests, 1, 'the actual lifetime transport performs one prompt-version request');
  assert.equal(session._codexLatestPromptRefreshInFlight, false);
  assert.equal(capturedContext.controller.signal.aborted, true, 'the producer releases its genuine context after finalization');
  runtime.invalidate();
});
