'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const vm = require('node:vm');



function functionSource(name) {
  return S.extractFunctionSource(S.source, name, { kind: 'function', sourcePath: S.setupPath }).text;
}

function createSourceFormDocument(values = {}) {
  const reads = [];
  const fields = {
    'setup-gws-profile-label': { value: values.label ?? '' },
    'setup-gws-profile-config-dir': { value: values.configDir ?? '' },
    'setup-gws-profile-binary': { value: values.binary ?? '' },
    'setup-gws-profile-keyring': { value: values.keyringBackend ?? '' },
  };
  return {
    reads,
    document: {
      getElementById(id) {
        reads.push(String(id));
        return fields[id] || null;
      },
    },
  };
}

function readSourceFormFixture(document) {
  const labelEl = document.getElementById('setup-gws-profile-label');
  const configEl = document.getElementById('setup-gws-profile-config-dir');
  const binaryEl = document.getElementById('setup-gws-profile-binary');
  const keyringEl = document.getElementById('setup-gws-profile-keyring');
  return {
    label: labelEl ? labelEl.value.trim() : '',
    configDir: configEl ? configEl.value.trim() : '',
    binary: binaryEl && binaryEl.value.trim() ? binaryEl.value.trim() : 'gws',
    keyringBackend: keyringEl ? keyringEl.value : '',
  };
}

function sourceSlicedSaveWrapper(services, document) {
  const wrapper = { document, _getSetupPrivateServicesLifetime: () => services.lifetime };
  vm.runInNewContext(`${functionSource('saveGoogleProfileSource')}\nthis.invokeSaveGoogleProfileSource = saveGoogleProfileSource;`, wrapper);
  return wrapper.invokeSaveGoogleProfileSource;
}

function makeSessionStorage(seed = {}) {
  const values = new Map(Object.entries(seed));
  const reads = [];
  const writes = [];
  const storage = {
    getItem(key) {
      reads.push(String(key));
      return values.get(String(key)) ?? null;
    },
    setItem(key, value) {
      writes.push({ key: String(key), value: String(value) });
      values.set(String(key), String(value));
    },
    removeItem(key) {
      values.delete(String(key));
    },
  };
  return { storage, values, reads, writes };
}

function ownerAuth(ownerSessionId, ownerGeneration) {
  return {
    authenticated: true,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId,
    ownerGeneration,
    isLoopback: false,
  };
}

function createOwnerRuntime(initialAuth) {
  const { webcrypto } = crypto;
  const location = { origin: 'https://gws-private-fixture.test' };
  const browserStorage = new Map();
  const window = {
    crypto: webcrypto,
    location,
    localStorage: {
      getItem: key => browserStorage.get(key) ?? null,
      setItem: (key, value) => browserStorage.set(key, String(value)),
      removeItem: key => browserStorage.delete(key),
    },
  };
  let auth = initialAuth;
  const identityFetch = async url => {
    const pathname = new URL(url, location.origin).pathname;
    if (pathname === '/api/auth/identity') {
      const identity = { instanceId: 'gws-private-fixture-instance' };
      return new Response(JSON.stringify({
        ok: true, auth, manifest: { ok: true, instanceId: identity.instanceId, identity },
      }), { status: 200 });
    }
    throw new Error(`unexpected private-scope request: ${pathname}`);
  };
  const scope = S.PrivateStateScope.createPrivateStateScope({
    fetch: identityFetch,
    location,
    crypto: webcrypto,
    storage: window.localStorage,
  });
  const runtime = S.RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window,
    scopeApi: { createPrivateStateScope: () => scope },
    desktopAccess: { getRawFetch: () => identityFetch },
  });
  const access = runtime.createAccessFacade();
  return {
    runtime,
    access,
    window,
    setAuth: value => { auth = value; },
    getAuth: () => auth,
  };
};

async function replaceOwner(fixture, leaseA, ownerSessionId, ownerGeneration) {
  fixture.setAuth(ownerAuth(ownerSessionId, ownerGeneration));
  assert.equal(await fixture.access.verifyCurrent(leaseA), false,
    'the actual private scope rejects the old raw owner identity');
  assert.equal(fixture.access.capture(), null, 'owner A retires before owner B preparation');
  const leaseB = await fixture.runtime.prepare();
  assert.ok(leaseB && leaseB !== leaseA, 'owner B receives a fresh genuine lease');
  assert.equal(await fixture.access.verifyCurrent(leaseB), true);
  return leaseB;
}

function createConnectedServicesContext({
  fixture, fetch, render, renderError, renderMcpIntegrations, getMcpPort, now, AbortController: AbortControllerImpl,
  eventSource, setTimeout, clearTimeout, setInterval, clearInterval, setupToast, toastOAuthNotice,
  confirm, document, onDisposeError, onAbortError, onCacheError, reportPollError, clearView,
  getAccess, getToken, isSetupVisible, readProfileSourceForm,
}) {
  let lifetime;
  let timerId = 0;
  const intervals = new Map();
  const timeouts = new Map();
  const window = fixture.window;
  if (!window.addEventListener) window.addEventListener = () => {};
  const documentForSetup = document || { hidden: false, addEventListener() {}, getElementById: () => null };
  const timers = {
    setTimeout: setTimeout || ((callback, ms) => {
      const id = ++timerId;
      timeouts.set(id, { callback, ms });
      return id;
    }),
    clearTimeout: clearTimeout || (id => { timeouts.delete(id); }),
    setInterval: setInterval || ((callback, ms) => {
      const id = ++timerId;
      intervals.set(id, { callback, ms });
      return id;
    }),
    clearInterval: clearInterval || (id => { intervals.delete(id); }),
  };
  lifetime = S.SetupPrivateServicesLifetime.create({
    getAccess: getAccess || (() => fixture.access),
    getToken: getToken || (() => 'gws-fixture-token'),
    fetch,
    getEventSource: () => eventSource || S.FixtureEventSource,
    AbortController: AbortControllerImpl === undefined ? AbortController : AbortControllerImpl,
    window,
    document: documentForSetup,
    now: now || (() => Date.now()),
    isSetupVisible: isSetupVisible || (() => true),
    refreshAccessHealth() {},
    ...timers,
    renderConnectedServices: (context, data, options) => render?.(context, data, options) !== false,
    renderLoadError: context => renderError?.(context),
    renderMcpIntegrations: (context, data, options, nodes, claimCurrent) => renderMcpIntegrations
      ? renderMcpIntegrations(context, data, options, nodes, claimCurrent)
      : true,
    getMcpPort,
    clearView: clearView || (view => { view.container?.replaceChildren?.(); }),
    setupToast: (...args) => setupToast?.(...args),
    toastOAuthNotice: (...args) => (toastOAuthNotice || setupToast)?.(...args),
    confirm: (...args) => confirm?.(...args) || false,
    handleGoogleAuthError: (context, data, profileId) => lifetime.handleGoogleAuthError(context, data, profileId),
    reportPollError: reportPollError || ((_scope, error) => error?.message || String(error || '')),
    pollTimeoutText: (message, lastError) => lastError ? `${message} Last error: ${lastError}` : message,
    pollTimedOut: (attempts, maxAttempts) => Number(attempts || 0) > Number(maxAttempts || 0),
    readProfileSourceForm: readProfileSourceForm || (() => ({ label: 'Fixture source', configDir: 'fixture-config' })),
    findGoogleAccount: (data, email, profileId) => {
      const expectedEmail = String(email || '').toLowerCase();
      const expectedProfile = profileId ? String(profileId) : null;
      return (data?.accounts || []).find(account => account && String(account.email || '').toLowerCase() === expectedEmail
        && (!expectedProfile || String(account.profileId || '') === expectedProfile)) || null;
    },
    onDisposeError,
    onAbortError,
    onCacheError,
  });
  return { lifetime, intervals, timeouts };
}

function trackFixtureControls(lifetime, context, nodes) {
  const residents = new Set(nodes.filter(Boolean));
  const container = { contains: node => residents.has(node) };
  lifetime.trackView(context, { container });
  for (const node of residents) lifetime.bindControl(context, node);
  return container;
}

function heldResponseJson(data) {
  let release;
  let markStarted;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { markStarted = resolve; });
  const response = new Response(JSON.stringify(data), { status: 200 });
  const nativeJson = response.json.bind(response);
  response.json = async () => {
    markStarted();
    await gate;
    return nativeJson();
  };
  return { response, started, release: () => release() };
}

async function requireHeldBody(body, operation, description) {
  const phase = await Promise.race([
    body.started.then(() => 'body-started'),
    Promise.resolve(operation).then(() => 'operation-settled'),
  ]);
  assert.equal(phase, 'body-started', description);
}

function healthyAccount(email, profileId) {
  return {
    email,
    profileId,
    tokenValid: true,
    reauthRequired: false,
    authIssue: '',
    apis: { gmail: true },
    routerStatus: { agentOk: true },
  };
}

function saveForm(label, configDir) {
  const writes = [];
  let textContent = 'Save source';
  let disabled = false;
  const saveButton = {};
  Object.defineProperties(saveButton, {
    textContent: { get: () => textContent, set: value => { textContent = String(value); writes.push(['textContent', textContent]); } },
    disabled: { get: () => disabled, set: value => { disabled = Boolean(value); writes.push(['disabled', disabled]); } },
  });
  return {
    writes,
    saveButton,
    label: { value: label },
    configDir: { value: configDir },
    binary: { value: 'gws' },
    keyring: { value: 'auto' },
    snapshot: () => ({ textContent, disabled }),
  };
}

function accountActionFixture({ fixture, fetch, setupToast, confirm, onServiceRender } = {}) {
  const fields = {
    'setup-gws-client-save-btn': { textContent: 'Save OAuth client', disabled: false },
    'setup-gws-client-label': { value: 'Fixture OAuth client' },
    'setup-gws-client-domains': { value: 'example.test, fixture.test' },
    'setup-gws-client-json': { value: '{"type":"fixture-secret"}' },
  };
  const calls = { fetch: [], serviceFetch: [], serviceRenders: [], toasts: [], confirms: [] };
  const document = { getElementById: id => fields[id] || null, hidden: false, addEventListener() {} };
  const controlledFetch = async (...args) => {
    const [url, options] = args;
    calls.fetch.push(args);
    if (String(url).includes('summary=1') || String(url) === '/api/memda/gws/accounts') {
      calls.serviceFetch.push(args);
      if (String(url).includes('summary=1')) throw new Error('fixture summary endpoint unavailable');
      return new Response(JSON.stringify({ accounts: [] }), { status: 200 });
    }
    return fetch(...args);
  };
  const toast = (...args) => { calls.toasts.push(args); setupToast?.(...args); };
  const confirmAction = (...args) => {
    calls.confirms.push(args);
    return confirm ? confirm(...args) : true;
  };
  let services;
  services = createConnectedServicesContext({
    fixture,
    document,
    fetch: controlledFetch,
    setupToast: toast,
    confirm: confirmAction,
    render: (context, data, options) => {
      calls.serviceRenders.push(data);
      return onServiceRender?.({ context, data, options, fields, calls, services }) !== false;
    },
  });
  const sandbox = {
    document,
    _getSetupPrivateServicesLifetime: () => services.lifetime,
    fetch: controlledFetch,
    setupToast: toast,
    confirm: confirmAction,
  };
  vm.runInNewContext([
    functionSource('loadConnectedServices'),
    functionSource('saveGoogleOAuthClient'),
    functionSource('removeGoogleAccount'),
    functionSource('setDefaultGoogleAccount'),
    'this.actions = { saveGoogleOAuthClient, removeGoogleAccount, setDefaultGoogleAccount };',
  ].join('\n'), sandbox);
  return { actions: sandbox.actions, fields, calls, document, services };
}

function mcpFixtureData(marker) {
  return { fixtureMarker: marker, data: [{ name: marker, status: 'connected' }] };
}

function observableMcpNode(id, calls, initial = {}) {
  const node = {};
  for (const property of ['textContent', 'disabled', 'className']) {
    let value = initial[property] ?? (property === 'textContent' || property === 'className' ? '' : false);
    Object.defineProperty(node, property, {
      enumerable: true,
      get: () => value,
      set: next => { value = next; calls.controlWrites.push([id, property, next]); },
    });
  }
  let display = initial.display || '';
  node.style = {};
  Object.defineProperty(node.style, 'display', {
    enumerable: true,
    get: () => display,
    set: next => { display = next; calls.controlWrites.push([id, 'style.display', next]); },
  });
  return node;
}

function createMcpSourceFixture({
  fixture, fetch, session = makeSessionStorage(), AbortControllerImpl, onContainerReplace, getAccess, now,
}) {
  const calls = { fetch: [], toasts: [], renders: [], controlWrites: [], pendingReloads: [] };
  const fields = {
    'setup-mcp-integrations': { marker: 'initial', children: [], replaceChildren(...children) {
      this.children = children;
      calls.controlWrites.push(['setup-mcp-integrations', 'replaceChildren']);
      const findMarker = nodes => {
        for (const node of nodes || []) {
          if (node?.fixtureMarker || node?.marker) return node.fixtureMarker || node.marker;
          const nested = findMarker(node?.children);
          if (nested) return nested;
          if (node?.textContent) return node.textContent;
        }
        return '';
      };
      this.marker = findMarker(children) || 'empty';
      onContainerReplace?.(fields);
    } },
    'setup-mcp-test-btn': observableMcpNode('setup-mcp-test-btn', calls, { textContent: 'Test Connection' }),
    'setup-mcp-test-result': observableMcpNode('setup-mcp-test-result', calls),
    'setup-mcp-fix-btn': observableMcpNode('setup-mcp-fix-btn', calls, { textContent: 'Repair Configs' }),
  };
  const document = { getElementById: id => fields[id] || null, hidden: false, addEventListener() {} };
  document.createDocumentFragment = () => ({ children: [], appendChild(node) { this.children.push(node); } });
  document.createElement = tagName => ({ tagName, children: [], style: {}, appendChild(node) { this.children.push(node); } });
  const controlledFetch = async (...args) => {
    calls.fetch.push(args);
    return fetch(...args);
  };
  const toast = (...args) => calls.toasts.push(args);
  let sourceRenderer;
  const renderMcpIntegrations = (context, data, options, nodes, claimCurrent) => {
    calls.renders.push({ data, options });
    return sourceRenderer(data, options, context, nodes, claimCurrent);
  };
  const services = createConnectedServicesContext({
    fixture, document, fetch: controlledFetch, setupToast: toast, renderMcpIntegrations,
    getMcpPort: () => 32109, AbortController: AbortControllerImpl, getAccess, now,
  });
  const sandbox = {
    document,
    sessionStorage: session.storage,
    fetch: controlledFetch,
    setupToast: toast,
    _getSetupPrivateServicesLifetime: () => services.lifetime,
    _mcpPort: 32109,
    mcpDimMsg: text => ({ marker: String(text), textContent: String(text) }),
    _setupRefreshNote: text => ({ kind: 'refresh', textContent: String(text) }),
    buildMcpRow: item => ({ kind: 'row', marker: String(item.name || ''), textContent: String(item.name || '') }),
  };
  vm.runInNewContext([
    "var SETUP_MCP_INTEGRATIONS_CACHE_KEY = 'ctm-setup-mcp-integrations-v1';",
    'var SETUP_SESSION_CACHE_MAX_AGE_MS = 600000;',
    'var _mcpIntegrationsCache = null;',
    functionSource('_readSetupSessionCache'),
    functionSource('_writeSetupSessionCache'),
    functionSource('_renderMcpIntegrations'),
    functionSource('loadMcpIntegrations'),
    functionSource('testMcpConnection'),
    functionSource('fixMcpConfigs'),
    'this.actions = { loadMcpIntegrations, testMcpConnection, fixMcpConfigs };',
    'this.writeSessionCache = _writeSetupSessionCache;',
    'this.renderMcpIntegrations = _renderMcpIntegrations;',
  ].join('\n'), sandbox);
  sourceRenderer = sandbox.renderMcpIntegrations;
  const sourceLoad = sandbox.loadMcpIntegrations;
  sandbox.loadMcpIntegrations = (...args) => {
    const pending = sourceLoad(...args);
    calls.pendingReloads.push(pending);
    return pending;
  };
  return { actions: sandbox.actions, sandbox, fields, calls, document, services, session: session.storage, sessionValues: session.values };
}

function mcpControlSnapshot(ui) {
  const testButton = ui.fields['setup-mcp-test-btn'];
  const result = ui.fields['setup-mcp-test-result'];
  return {
    containerMarker: ui.fields['setup-mcp-integrations'].marker,
    testButtonText: testButton.textContent,
    testButtonDisabled: testButton.disabled,
    resultClass: result.className,
    resultDisplay: result.style.display,
    resultText: result.textContent,
    fixButtonText: ui.fields['setup-mcp-fix-btn'].textContent,
    fixButtonDisabled: ui.fields['setup-mcp-fix-btn'].disabled,
  };
}

function mcpRenderedText(container) {
  const collect = nodes => (nodes || []).flatMap(node => [
    typeof node?.textContent === 'string' ? node.textContent : '',
    ...collect(node?.children),
  ]);
  return collect(container.children).filter(Boolean).join(' ');
}
exports.functionSource = functionSource;
exports.createSourceFormDocument = createSourceFormDocument;
exports.readSourceFormFixture = readSourceFormFixture;
exports.sourceSlicedSaveWrapper = sourceSlicedSaveWrapper;
exports.makeSessionStorage = makeSessionStorage;
exports.ownerAuth = ownerAuth;
exports.createOwnerRuntime = createOwnerRuntime;
exports.replaceOwner = replaceOwner;
exports.createConnectedServicesContext = createConnectedServicesContext;
exports.trackFixtureControls = trackFixtureControls;
exports.heldResponseJson = heldResponseJson;
exports.requireHeldBody = requireHeldBody;
exports.healthyAccount = healthyAccount;
exports.saveForm = saveForm;
exports.accountActionFixture = accountActionFixture;
exports.mcpFixtureData = mcpFixtureData;
exports.observableMcpNode = observableMcpNode;
exports.createMcpSourceFixture = createMcpSourceFixture;
exports.mcpControlSnapshot = mcpControlSnapshot;
exports.mcpRenderedText = mcpRenderedText;
