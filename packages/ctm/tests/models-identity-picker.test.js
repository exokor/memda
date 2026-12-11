'use strict';
// @test-inputs: ../public/js/app/models-paged-client.js ../public/js/private-state-scope.js ../public/js/root-private-state-runtime.js

// Pure-function coverage for the
// picker grouping and policy-sentence helpers in
// public/js/app/models-identity.js. Loaded with a minimal DOM/DOMPurify
// stub via vm (jsdom-free string assertions, matching the idiom in
// tests/models-route-groups-ui.test.js) since the module attaches a
// wiring IIFE that expects `window`/`document`/`fetch`/`DOMPurify` to
// exist but this file only exercises the pure grouping/sentence builders,
// never the DOM-writing wrappers.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');

const { captureFrontendProgram, runFrontendProgram, readFrontendSource } = require('../bin/frontend-source');
let identityProgram;
let pagedProgram;
test.before(async () => {
  [identityProgram, pagedProgram] = await Promise.all([
    captureFrontendProgram('js/app/models-identity.js'), captureFrontendProgram('js/app/models-paged-client.js'),
  ]);
});

// `preDefinedWindowGlobals`: functions to seed on `window` BEFORE the source
// runs, so the wiring IIFE at the bottom of models-identity.js (which only
// wraps a name if `typeof window.<name> === 'function'`) has something to
// find and wrap -- this is how the guard test below observes the wrap
// happening without a real models-tab.js/models-providers.js/
// models-gateways.js loaded.
function loadModelsIdentityWindow(preDefinedWindowGlobals = {}, extraContext = {}) {
  const documentStub = {
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener: () => {},
    contains: () => false,
  };
  const context = {
    window: { ...preDefinedWindowGlobals },
    document: documentStub,
    fetch: () => Promise.reject(new Error('fetch not stubbed for this test')),
    ...extraContext,
    DOMPurify: { sanitize: (html) => html },
    CSS: { escape: (s) => s },
    escHtml: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    console,
  };
  context.window.state = { token: 'test-token' };
  vm.createContext(context);
  // models-identity.js uses a helper from the shared paged-client script, which index.html loads first.
  runFrontendProgram(pagedProgram, context);
  runFrontendProgram(identityProgram, context);
  context.window.__context = context;
  return context.window;
}

function loadModelsIdentity() {
  return loadModelsIdentityWindow().ModelsIdentity;
}

async function createActualPagedRoot() {
  const owner = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'models-paged-root-owner', ownerGeneration: 44,
    ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000 };
  // The private scope reads auth + manifest in ONE atomic request.
  const manifest = { ok: true, cloneDetected: false,
    instanceId: 'models-paged-root-instance', identity: { instanceId: 'models-paged-root-instance' } };
  const fetch = async url => String(url) === '/api/auth/identity'
    ? { ok: true, status: 200, json: async () => ({ ok: true, auth: owner, manifest }) }
    : { ok: true, status: 200, json: async () => manifest };
  const window = { location: { origin: 'https://models-paged-fixture.example' }, crypto: webcrypto,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, console };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window, scopeApi: PrivateStateScope,
    desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => fetch, isMutationBlocked: () => false },
  });
  const lease = await runtime.prepare();
  assert.ok(lease, 'paged loader test prepares a real Root SHA-scoped lease');
  return { runtime, lease, access: runtime.createAccessFacade() };
}

test('paged catalog loader aborts a held body and suppresses progress or next-page work after Root retirement', async () => {
  const root = await createActualPagedRoot();
  const win = loadModelsIdentityWindow();
  const ownerAbort = new AbortController();
  assert.equal(root.access.registerDisposer(root.lease, () => ownerAbort.abort()), true);
  let releaseBody;
  let firstSignal = null;
  let fetchCount = 0;
  const progress = [];
  const loader = win.__context.fetchAllModelPages;
  assert.equal(typeof loader, 'function');
  const loading = loader('/api/models/coding-catalog', {
    pageSize: 1, maxPages: 3, token: 'root-A-token', signal: ownerAbort.signal,
    isCurrent: () => root.access.isCurrent(root.lease),
    fetchImpl: async (_url, options) => {
      fetchCount += 1;
      firstSignal = options.signal;
      return { ok: true, status: 200, text: () => new Promise(resolve => { releaseBody = resolve; }) };
    },
    onProgress: (...args) => progress.push(args),
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof releaseBody, 'function', 'the first page body is held after request dispatch');
  root.runtime.invalidate();
  const pageSignalAborted = Boolean(firstSignal && firstSignal.aborted);
  releaseBody(JSON.stringify({ models: [{ model_id: 'private-A-model' }], next_page_token: 'A-next', total_size: 2 }));
  await loading.catch(() => null);
  assert.equal(pageSignalAborted, true, 'the originating signal aborts the in-flight page body');
  assert.equal(fetchCount, 1, 'A cannot dispatch a next page after retirement');
  assert.deepEqual(progress, [], 'A cannot publish page progress after retirement');
});

test('paged catalog re-verifies the genuine Root lease after a held body when auth changes without explicit reprepare', async () => {
  const authA = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'models-paged-unsignaled-a', ownerGeneration: 51,
    ownerExpiresAt: 1900000000000, ownerIdleExpiresAt: 1899999900000 };
  const authB = { ...authA, ownerSessionId: 'models-paged-unsignaled-b', ownerGeneration: 52 };
  let activeAuth = authA;
  const authReads = [];
  const manifest = { ok: true, cloneDetected: false,
    instanceId: 'models-paged-unsignaled-instance', identity: { instanceId: 'models-paged-unsignaled-instance' } };
  // The private scope reads auth + manifest in ONE atomic request.
  const rawFetch = async (url) => {
    if (String(url) === '/api/auth/identity') {
      authReads.push(activeAuth.ownerSessionId);
      return { ok: true, status: 200, json: async () => ({ ok: true, auth: activeAuth, manifest }) };
    }
    return { ok: true, status: 200, json: async () => manifest };
  };
  const rootWindow = { location: { origin: 'https://models-paged-unsignaled.example' }, crypto: webcrypto,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, console };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({ window: rootWindow, scopeApi: PrivateStateScope,
    desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => rawFetch, isMutationBlocked: () => false } });
  const lease = await runtime.prepare();
  const access = runtime.createAccessFacade();
  assert.ok(lease);
  let releaseBody;
  let fetchCount = 0;
  const progress = [];
  const loader = loadModelsIdentityWindow().__context.fetchAllModelPages;
  const loading = loader('/api/models/coding-catalog', {
    pageSize: 1, maxPages: 3, token: 'root-A-token',
    isCurrent: () => access.isCurrent(lease),
    verifyCurrent: () => access.verifyCurrent(lease),
    fetchImpl: async () => {
      fetchCount += 1;
      if (fetchCount > 1) return { ok: true, status: 200, text: async () => JSON.stringify({ models: [], next_page_token: '', total_size: 2 }) };
      return { ok: true, status: 200, text: () => new Promise((resolve) => { releaseBody = resolve; }) };
    },
    onProgress: (...args) => progress.push(args),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof releaseBody, 'function', 'the real page body is held after headers');
  activeAuth = authB;
  releaseBody(JSON.stringify({ models: [{ model_id: 'private-A-model' }], next_page_token: 'A-next', total_size: 2 }));
  const failure = await loading.catch((error) => error);
  assert.ok(failure, 'the newly observed principal change makes the catalog result neutral');
  assert.equal(failure.code, 'private_state_paused');
  assert.equal(fetchCount, 1, 'the newly revealed next-page token is not dispatched after re-verification fails');
  assert.deepEqual(progress, [], 'private A model rows are not emitted to progress after auth changes');
  assert.equal(authReads.at(-1), authB.ownerSessionId, 'the held body is followed by genuine auth reads that detect B');
  assert.ok(authReads.length > 2, 'catalog fetch performs real verification in addition to initial preparation');
  assert.equal(access.isCurrent(lease), false);
});

test('POLICY_SENTENCES carries the exact sentence for each policy value', () => {
  const ModelsIdentity = loadModelsIdentity();
  assert.equal(ModelsIdentity.POLICY_SENTENCES.direct, 'Direct: direct routes first; gateway routes are offered, never chosen automatically.');
  assert.equal(ModelsIdentity.POLICY_SENTENCES.portkey, 'Gateway: gateway routes first; direct is offered.');
  assert.match(ModelsIdentity.POLICY_SENTENCES.auto, /fails over to a gateway route only when direct is out of quota or its circuit is open/);
});

// buildWorkerRouteOptions no longer takes a `feed` --
// it groups straight off `models[].identity_id`/`identity_display_name`,
// the fields the SERVER stamps (a model_identity_map join) onto the exact
// `models` array the worker picker already loads. No unfiltered-feed
// dependency, so the real production shape is these two fields present or
// absent on each model row -- never routes[].
test('buildWorkerRouteOptions groups by identity_id/identity_display_name straight off the model row, keeps the built-in default first', () => {
  const ModelsIdentity = loadModelsIdentity();
  const providers = [{ id: 'p1', name: 'Modal', enabled: true, type: 'modal' }];
  const models = [
    { id: 'r2', provider_id: 'p1', model_id: 'glm-5-2-fp8', display_name: 'GLM 5.2 (fp8)', enabled: true, identity_id: 'zai/glm-5.2', identity_display_name: 'GLM 5.2' },
    { id: 'r3', provider_id: 'p1', model_id: 'glm-5-2-fp8', display_name: 'GLM 5.2 (fp8) tenant B', enabled: true, identity_id: 'zai/glm-5.2', identity_display_name: 'GLM 5.2' },
  ];
  const options = ModelsIdentity.buildWorkerRouteOptions(providers, models, '', { label: 'Default · Anthropic' });
  assert.equal(options[0].value, '');
  assert.equal(options[0].label, 'Default · Anthropic');
  assert.equal(options.length, 3);
  assert.ok(options[1].label.indexOf('[GLM 5.2]') === 0, `expected the first identity route to carry the [GLM 5.2] group prefix, got: ${options[1].label}`);
  assert.ok(options[2].label.indexOf('[') === -1, 'the second route under the same identity does not repeat the group prefix');
});

test('buildWorkerRouteOptions falls back to ungrouped (no prefix) when identity_id is absent from a model row', () => {
  const ModelsIdentity = loadModelsIdentity();
  const providers = [{ id: 'p1', name: 'Direct', enabled: true, type: 'openai' }];
  const models = [{ id: 'r9', provider_id: 'p1', model_id: 'some-model', display_name: 'Some Model', enabled: true }];
  const options = ModelsIdentity.buildWorkerRouteOptions(providers, models, '', { label: 'Default' });
  assert.equal(options.length, 2);
  assert.ok(options[1].label.indexOf('[') === -1, 'no identity on the row means no group prefix');
});

// Guard: the wiring IIFE at the bottom of models-identity.js
// wraps four globals from the three capped host files by NAME, at load
// time, because those files can't take a call-site edit (controller
// ruling). A silent rename of any of the four in its host file would
// disable that surface with no error anywhere -- this is the tripwire. It
// pre-defines each of the four as a counting stub BEFORE the source runs
// (mirroring how the real host files would have defined them first, since
// they load earlier in index.html), then asserts (a) the wrap actually
// replaced the reference, and (b) the three DOM-wrapping wrappers still
// call their original exactly once. `_delegatedWorkerRouteOptions` is the
// one exception: it groups straight off
// `models[].identity_id` now, with no unfiltered-feed fallback needed, so
// its wrapper never calls the original at all -- it is asserted to return
// the grouped {value,label,selected} shape directly instead.
test('wiring IIFE wraps all four host globals by name; the three DOM wrappers still call their original exactly once', () => {
  const calls = { showModelProviderEditDialog: 0, renderModelProviders: 0, renderModelGateways: 0, _delegatedWorkerRouteOptions: 0 };
  const originals = {
    showModelProviderEditDialog: (type) => { calls.showModelProviderEditDialog += 1; return { type }; },
    renderModelProviders: () => { calls.renderModelProviders += 1; return 'rendered'; },
    renderModelGateways: () => { calls.renderModelGateways += 1; return 'rendered'; },
    _delegatedWorkerRouteOptions: (providers, models, selectedModelRegistryId) => {
      calls._delegatedWorkerRouteOptions += 1;
      return [{ value: '', label: 'stub', selected: true }];
    },
  };
  const win = loadModelsIdentityWindow(originals);

  for (const name of Object.keys(originals)) {
    assert.notStrictEqual(win[name], originals[name], `wiring IIFE did not wrap window.${name} -- a future rename would silently disable this surface`);
    assert.equal(typeof win[name], 'function', `window.${name} must still be a function after wrapping`);
  }

  win.showModelProviderEditDialog('zai');
  assert.equal(calls.showModelProviderEditDialog, 1);
  win.renderModelProviders();
  assert.equal(calls.renderModelProviders, 1);
  win.renderModelGateways();
  assert.equal(calls.renderModelGateways, 1);

  const options = win._delegatedWorkerRouteOptions([{ id: 'p1', name: 'Direct', enabled: true }], [{ id: 'r1', provider_id: 'p1', model_id: 'm1', enabled: true }], '');
  assert.equal(calls._delegatedWorkerRouteOptions, 0, 'the worker-route-options wrapper never falls back to the original -- grouping absence is per-row, not per-call');
  assert.equal(options[0].value, '');
  assert.equal(options.length, 2);

  // Calling each wrapper a second time must not double-invoke the original
  // beyond what the call above already counted for THAT wrapper (no
  // reentrancy/loop wired into the wrap itself).
  win.showModelProviderEditDialog('openai');
  assert.equal(calls.showModelProviderEditDialog, 2);
});

// ---------------------------------------------------------------------------
// Verify status line, polling, model selector.
// ---------------------------------------------------------------------------
const PIN = { provider_id: 'ollama-local', model_id: 'gemma4:26b', local: true };
const FINISHED_RUN = {
  started_at: '2026-09-29T10:00:00.000Z', finished_at: '2026-09-29T10:01:00.000Z', limit: 20, planned: 3, done: 3,
  proposed: 1, unchanged: 1, disputed: 0, errored: 1, skipped: 0, response_format: 'json_schema',
  last_error: { code: null, message: 'connect ECONNREFUSED', tls: false, hint: null },
};

test('status line: no_pin, running and idle each read as plain sentences', () => {
  const MI = loadModelsIdentity();
  assert.equal(MI.statusLine({ state: 'no_pin', pin: null, run: null }), 'No model is set for checking names.');
  assert.equal(MI.statusLine({ state: 'running', pin: PIN, run: { done: 2, planned: 5 } }), 'Checking 2 of 5…');
  const idle = MI.statusLine({ state: 'idle', pin: PIN, pending_low_confidence: 4, run: null });
  assert.match(idle, /^Checking uses ollama-local \/ gemma4:26b\./);
  assert.match(idle, /4 names not yet confirmed/);
  assert.equal(MI.statusLine(null), 'Could not read the status.');
  for (const text of [idle, MI.statusLine({ state: 'no_pin' })]) assert.ok(!text.includes('!'));
});

test('run summary: counts, and the hint wins over the message when present', () => {
  const MI = loadModelsIdentity();
  const text = MI.runSummary(FINISHED_RUN);
  assert.match(text, /1 proposed, 1 unchanged, 0 disputed, 1 errored\./);
  assert.match(text, /The last call failed\./);
  assert.ok(!text.includes('ECONNREFUSED'), 'the raw message never reaches the text');
  assert.match(MI.runSummary({ ...FINISHED_RUN, last_error: { code: 'ECONNREFUSED', message: 'https://secret.example/x failed', tls: false, hint: null } }), /The last call failed\. \(ECONNREFUSED\)/);
  const hinted = MI.runSummary({ ...FINISHED_RUN, last_error: { message: 'x', hint: 'Paste the root certificate.' } });
  assert.match(hinted, /Paste the root certificate\./);
  assert.ok(!hinted.includes(' x'));
  assert.ok(!MI.runSummary({ ...FINISHED_RUN, last_error: { code: null, message: 'https://secret.example/x', hint: null } }).includes('secret'));
  assert.equal(MI.runSummary(null), '');
  assert.equal(MI.runSummary({ ...FINISHED_RUN, finished_at: null }), '');
});

test('local rule mirrors the server: type, loopback, private IPv4, 100.64/10, .local; unknown when the row lacks a base URL', () => {
  const MI = loadModelsIdentity();
  for (const type of ['ollama', 'mlx', 'lmstudio']) assert.equal(MI.isLocalProvider({ type, base_url: 'https://api.example.com' }), true, type);
  for (const url of ['http://127.0.0.1:11434', 'http://localhost:8080/v1', 'http://[::1]:1/', 'http://10.0.0.2/v1', 'http://172.16.0.2', 'http://172.31.255.255', 'http://192.168.0.2', 'http://100.64.0.1', 'http://100.127.9.9', 'https://box-a.local/v1']) {
    assert.equal(MI.isLocalProvider({ type: 'openai', base_url: url }), true, url);
  }
  for (const url of ['https://api.openai.com/v1', 'http://172.32.0.1', 'http://100.128.0.1', 'http://11.0.0.1', 'http://192.169.0.1']) {
    assert.equal(MI.isLocalProvider({ type: 'openai', base_url: url }), false, url);
  }
  assert.equal(MI.isLocalProvider({ type: 'openai' }), null, 'no base URL: not a guess');
  assert.equal(MI.isLocalProvider(null), null);
});

test('paid confirm text names the unsure count and the estimated calls', () => {
  const MI = loadModelsIdentity();
  assert.equal(MI.paidConfirmText(7, 14), 'This model is not local. Checking the 7 names not yet confirmed makes about 14 calls to it.');
});

// A fake panel: `html` set on the verify block decides which controls exist;
// controls are recorded stubs the test clicks. Enough DOM for the poll/confirm flow.
function makeFakePanel() {
  const controls = {};
  function control() {
    const listeners = [];
    return { focus() { this.focused = true; }, disabled: false, value: '', textContent: '', innerHTML: '', events: {}, addEventListener(e, fn) { listeners.push(fn); (this.events[e] = this.events[e] || []).push(fn); }, fire(e) { (this.events[e] || []).forEach((fn) => fn()); }, click() { listeners.forEach((fn) => fn()); }, listeners };
  }
  function container() {
    const c = control();
    c.html = '';
    c.controls = {};
    Object.defineProperty(c, 'innerHTML', {
      get() { return c.html; },
      set(v) { c.html = v; c.controls = {}; },
    });
    c.querySelector = (sel) => {
      const attr = /\[([a-z-]+)\]/.exec(sel)[1];
      if (!c.html.includes(attr)) return null;
      c.controls[attr] = c.controls[attr] || control();
      return c.controls[attr];
    };
    return c;
  }
  const block = container();
  // the confirm holder lives inside the block markup and keeps its own html
  const panel = { querySelector: (sel) => (sel === '[data-identity-verify-block]' ? block : null), block, controls };
  return panel;
}

function makeTimers() {
  const alive = new Map();
  let next = 1;
  return {
    alive,
    setInterval: (fn) => { const id = next++; alive.set(id, fn); return id; },
    clearInterval: (id) => { alive.delete(id); },
    tickAll: () => Promise.all([...alive.values()].map((fn) => fn())),
  };
}

function flush() { return new Promise((r) => setImmediate(r)); }

function loadVerifyHarness({ statuses = [], docHas = true, fetchImpl, extraCtx = {} } = {}) {
  const timers = makeTimers();
  const requests = [];
  const doc = { querySelectorAll: () => [], getElementById: () => null, addEventListener: () => {}, contains: () => docHas };
  const queue = statuses.slice();
  const ctx = {
    document: doc,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    fetch: (url, options) => {
      requests.push({ url: String(url), options: options || {} });
      if (fetchImpl) return fetchImpl(String(url), options || {});
      const next = queue.length > 1 ? queue.shift() : queue[0];
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve({ ok: true, status: 200, json: async () => next });
    },
    _modelsLastModels: [
      { id: 'r-paid', provider_id: 'p-paid', model_id: 'big-model', enabled: true },
      { id: 'r-local', provider_id: 'p-local', model_id: 'gemma4:26b', enabled: true },
    ],
    _modelsLastProviders: [
      { id: 'p-paid', name: 'Paid', type: 'openai', base_url: 'https://api.openai.com/v1', enabled: true },
      { id: 'p-local', name: 'Local', type: 'ollama', base_url: 'http://127.0.0.1:11434', enabled: true },
    ],
    ...extraCtx,
  };
  const win = loadModelsIdentityWindow({}, ctx);
  return { MI: win.ModelsIdentity, timers, requests, doc, ctx: win.__context };
}

const RUNNING = (done) => ({ state: 'running', pin: PIN, pending_low_confidence: 3, run: { ...FINISHED_RUN, finished_at: null, done, planned: 3 } });
const IDLE = { state: 'idle', pin: PIN, pending_low_confidence: 3, run: FINISHED_RUN };
const NO_PIN = { state: 'no_pin', pin: null, pending_low_confidence: 0, run: null };

// The names check mounts the SHARED CtmModelPicker.field and saves through
// the SHARED modelsDefaultsPutChoice. Both are stubbed on the vm context (the field
// itself is covered by tests/model-picker-field.test.js), so these tests assert the
// mount spec and the helper call — never a <select> or an inline ack.
function loadFieldHarness({ status, roles = { strict_tasks: [] }, put = () => ({ ok: true }) } = {}) {
  const fields = [];
  const destroyed = [];
  const puts = [];
  const requests = [];
  const nextStatus = () => (typeof status === 'function' ? status() : status);
  const CtmModelPicker = {
    field(host, spec) {
      const handle = { spec, setValue() {}, setDisabled() {}, destroy() { destroyed.push(handle); } };
      fields.push({ host, spec, handle });
      return handle;
    },
  };
  const modelsDefaultsPutChoice = (taskType, choice, opts) => {
    puts.push({ taskType, choice, opts });
    return Promise.resolve(put(taskType, choice, opts));
  };
  const win = loadModelsIdentityWindow({}, {
    document: { querySelectorAll: () => [], getElementById: () => null, addEventListener: () => {}, contains: () => true },
    setInterval: () => 0,
    clearInterval: () => {},
    fetch: (url) => {
      const href = String(url);
      requests.push(href);
      if (href.indexOf('/api/models/roles') === 0) return Promise.resolve({ ok: true, status: 200, json: async () => roles });
      if (href.indexOf('/api/models/identity/verify/status') === 0) return Promise.resolve({ ok: true, status: 200, json: async () => nextStatus() });
      return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    },
    CtmModelPicker,
    modelsDefaultsPutChoice,
  });
  return { MI: win.ModelsIdentity, fields, destroyed, puts, requests, win };
}

test('panel: idle shows the Verify button, the model and the last run; no_pin shows the names field and no Verify button', async () => {
  const h = loadVerifyHarness({ statuses: [IDLE] });
  const panel = makeFakePanel();
  await h.MI.mountVerifyBlock(panel);
  assert.match(panel.block.html, /data-identity-verify-run/);
  assert.match(panel.block.html, /ollama-local \/ gemma4:26b/);
  assert.match(panel.block.html, /Last check finished/);
  assert.equal(h.timers.alive.size, 0);

  const h2 = loadVerifyHarness({ statuses: [{ state: 'no_pin', pin: null, pending_low_confidence: 5, run: null }] });
  const panel2 = makeFakePanel();
  await h2.MI.mountVerifyBlock(panel2);
  assert.match(panel2.block.html, /No model is set for checking names\./);
  assert.match(panel2.block.html, /data-identity-verify-field/);
  assert.ok(!/data-identity-verify-run/.test(panel2.block.html));
});

test('two consecutive Verify clicks leave exactly one poll interval alive', async () => {
  const h = loadVerifyHarness({
    fetchImpl: async (url) => ({ ok: true, status: url.includes('/verify/status') ? 200 : 202, json: async () => (url.includes('/verify/status') ? IDLE : { accepted: true, started: true, status: RUNNING(0) }) }),
  });
  const panel = makeFakePanel();
  await h.MI.mountVerifyBlock(panel);
  const first = panel.block.querySelector('[data-identity-verify-run]');
  first.click();
  await flush();
  assert.equal(h.timers.alive.size, 1);
  // a second click on the same (already rendered) button: the timer is replaced, not stacked
  first.click();
  await flush();
  assert.equal(h.timers.alive.size, 1);
});

test('poll updates the N of M line, stops when the run ends, and stops when the panel leaves the document', async () => {
  const h = loadVerifyHarness({ statuses: [RUNNING(1), RUNNING(2), IDLE] });
  const panel = makeFakePanel();
  await h.MI.mountVerifyBlock(panel);
  assert.match(panel.block.html, /Checking 1 of 3/);
  assert.equal(h.timers.alive.size, 1);
  await h.timers.tickAll();
  await flush();
  assert.match(panel.block.html, /Checking 2 of 3/);
  await h.timers.tickAll();
  await flush();
  assert.equal(h.timers.alive.size, 0, 'polling stops once the state leaves running');
  assert.match(panel.block.html, /1 proposed, 1 unchanged/);

  const h2 = loadVerifyHarness({ statuses: [RUNNING(1)] });
  const panel2 = makeFakePanel();
  await h2.MI.mountVerifyBlock(panel2);
  assert.equal(h2.timers.alive.size, 1);
  const before = h2.requests.length;
  h2.doc.contains = () => false; // the panel was removed
  await h2.timers.tickAll();
  assert.equal(h2.timers.alive.size, 0);
  assert.equal(h2.requests.length, before, 'no request is made for a removed panel');
});

test('a failing poll shows the message and gives up after five more failures', async () => {
  const h = loadVerifyHarness({ statuses: [RUNNING(1), new Error('down')] });
  const panel = makeFakePanel();
  await h.MI.mountVerifyBlock(panel);
  let ticks = 0;
  while (h.timers.alive.size && ticks < 20) { await h.timers.tickAll(); await flush(); ticks += 1; }
  assert.equal(ticks, 6, 'the first failure plus five more');
  assert.equal(h.timers.alive.size, 0);
  assert.equal(panel.block.controls['data-identity-verify-line'].textContent, 'Could not read the status.');
});

// A paid route is a 409 the shared helper turns into needsAck, and the
// field's own "Use paid route" retries through the same onChoose with
// acknowledgePaid — never an inline confirm of this file's own.
test('a paid route returns needsAck with the modelsIdentityPaidConfirmText message; the ack retry re-sends with acknowledgePaid', async () => {
  const h = loadFieldHarness({
    status: { state: 'no_pin', pin: null, pending_low_confidence: 7, run: null },
    put: (taskType, choice, opts) => (opts && opts.acknowledgePaid)
      ? { ok: true }
      : { ok: false, needsAck: true, message: opts.ackMessage({ estimated_calls: 14 }) },
  });
  const panel = makeFakePanel();
  await h.MI.mountVerifyBlock(panel);
  const onChoose = h.fields[0].spec.onChoose;

  const first = await onChoose({ identity_id: 'm/paid', route: 'r-paid' });
  assert.equal(first.ok, false);
  assert.equal(first.needsAck, true);
  assert.equal(first.message, 'This model is not local. Checking the 7 names not yet confirmed makes about 14 calls to it.');
  assert.equal(h.puts.length, 1);
  assert.equal(h.puts[0].taskType, 'model_identity');
  assert.equal(h.puts[0].opts.acknowledgePaid, false);
  await flush();

  const acked = await onChoose({ identity_id: 'm/paid', route: 'r-paid' }, { acknowledgePaid: true });
  assert.equal(acked.ok, true);
  assert.equal(h.puts.length, 2);
  assert.equal(h.puts[1].opts.acknowledgePaid, true);
});

test('mounts the shared picker with purpose task:model_identity, empty label Not set, and the stored pinned value', async () => {
  const h = loadFieldHarness({
    status: IDLE,
    roles: { strict_tasks: [{ task: 'model_identity', registry_id: 'r-local', identity_id: 'zai/glm-5.2', route_mode: 'pinned' }] },
  });
  const panel = makeFakePanel();
  await h.MI.mountVerifyBlock(panel);
  assert.equal(h.fields.length, 1);
  const spec = h.fields[0].spec;
  assert.equal(spec.purpose, 'task:model_identity');
  assert.equal(spec.label, 'Model for checking names');
  assert.equal(spec.empty.label, 'Not set');
  // value/empty are built inside the vm realm, so compare fields, not object identity.
  assert.equal(spec.value.identity_id, 'zai/glm-5.2');
  assert.equal(spec.value.route, 'r-local');
  // No text filter and no <select> remain in the names check.
  assert.ok(!/data-identity-verify-filter/.test(panel.block.html));
  assert.ok(!/data-identity-verify-model/.test(panel.block.html));
  assert.ok(!/data-identity-verify-clear/.test(panel.block.html));
  assert.match(panel.block.html, /data-identity-verify-field/);
});

test('route auto for an auto row; a registry id with no identity id opens with no selection', async () => {
  const auto = loadFieldHarness({ status: IDLE, roles: { strict_tasks: [{ task: 'model_identity', registry_id: 'r-x', identity_id: 'maker/model', route_mode: 'auto' }] } });
  await auto.MI.mountVerifyBlock(makeFakePanel());
  assert.equal(auto.fields[0].spec.value.identity_id, 'maker/model');
  assert.equal(auto.fields[0].spec.value.route, 'auto');

  const legacy = loadFieldHarness({ status: IDLE, roles: { strict_tasks: [{ task: 'model_identity', registry_id: 'r-legacy', route_mode: 'pinned' }] } });
  await legacy.MI.mountVerifyBlock(makeFakePanel());
  assert.equal(legacy.fields[0].spec.value, null, 'a registry id with no identity id opens with no selection');
});

test('choosing Not set calls the helper with a null choice and the status line returns to no model set', async () => {
  let calls = 0;
  const h = loadFieldHarness({
    status: () => (++calls === 1 ? IDLE : NO_PIN),
    roles: { strict_tasks: [{ task: 'model_identity', registry_id: 'r-local', identity_id: 'maker/model', route_mode: 'pinned' }] },
    put: () => ({ ok: true }),
  });
  const panel = makeFakePanel();
  await h.MI.mountVerifyBlock(panel);
  const result = await h.fields[0].spec.onChoose(null);
  assert.equal(result.ok, true);
  assert.equal(h.puts[0].taskType, 'model_identity');
  assert.equal(h.puts[0].choice, null);
  await flush();
  assert.match(panel.block.html, /No model is set for checking names\./);
});

test('[data-identity-verify-block] and [data-identity-verify-run] still exist, and no field mounts mid-run', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app', 'models-identity', 'parts', '01.js'), 'utf8');
  assert.ok(src.includes('data-identity-verify-block'), 'the block attribute is still rendered');
  assert.ok(src.includes('data-identity-verify-run'), 'the run button attribute is still rendered');

  const idle = loadFieldHarness({ status: IDLE, roles: { strict_tasks: [] } });
  const panel = makeFakePanel();
  await idle.MI.mountVerifyBlock(panel);
  assert.match(panel.block.html, /data-identity-verify-run/);
  assert.match(panel.block.html, /data-identity-verify-field/);
  assert.equal(idle.fields.length, 1);

  const running = loadFieldHarness({ status: RUNNING(1), roles: { strict_tasks: [] } });
  const runningPanel = makeFakePanel();
  await running.MI.mountVerifyBlock(runningPanel);
  assert.ok(!/data-identity-verify-field/.test(runningPanel.block.html));
  assert.equal(running.fields.length, 0, 'no field is mounted while a run is in progress');
});

test('the filter, <select>, Clear, inline ack and selectOptionsHtml export are removed', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app', 'models-identity', 'parts', '01.js'), 'utf8');
  for (const gone of [
    'modelsIdentitySelectOptionsHtml', '_modelsIdentitySelectorRows', '_modelsIdentitySelectOpts',
    'MODELS_IDENTITY_OTHER_CAP', '_modelsIdentitySelectorHtml', 'data-identity-verify-filter',
    'data-identity-verify-model', 'data-identity-verify-clear', 'data-identity-verify-confirm',
    'data-identity-ack', '_modelsIdentitySetTaskDefault', '_modelsIdentityChooseModel',
    '_modelsIdentityShowPaidConfirm', 'selectOptionsHtml',
  ]) {
    assert.ok(!src.includes(gone), `${gone} is still present in the names-check source`);
  }
  // The export is gone but the paid-confirm text stays.
  const MI = loadModelsIdentity();
  assert.equal(MI.selectOptionsHtml, undefined);
  assert.equal(typeof MI.paidConfirmText, 'function');
  assert.equal(MI.paidConfirmText(2, 4), 'This model is not local. Checking the 2 names not yet confirmed makes about 4 calls to it.');
});

// ---- models-provider-tls.js ----
// Pure rendering helpers exported on window.ModelsProviderTls; the call sites
// that already hold the parsed response (models-providers.js, models-tab.js)
// invoke them. The tripwires below fail if a call site is renamed away or the
// file starts wrapping fetch again.
const TLS_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app', 'models-provider-tls.js'), 'utf8');

function fakeEl(tag) {
  return {
    tag, id: '', className: '', style: { cssText: '' }, children: [], parentNode: null, _text: '',
    set textContent(v) { this._text = String(v); this.children = []; },
    get textContent() { return this._text + this.children.map((c) => c.textContent).join('\n'); },
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    insertBefore(child) { child.parentNode = this; this.children.push(child); return child; },
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this); },
    addEventListener() {},
    querySelector(sel) { return this.children.find((c) => sel === '.' + c.className) || null; },
    get nextSibling() { return null; },
  };
}

function loadTlsWindow({ byId = {} } = {}) {
  const body = fakeEl('body');
  const document = { createElement: fakeEl, getElementById: (id) => byId[id] || null, body };
  const context = { window: {}, document, console };
  vm.createContext(context);
  vm.runInContext(TLS_SOURCE, context, { filename: 'models-provider-tls.js' });
  return { win: context.window, body };
}

test('models-provider-tls never touches fetch, and every provider call site references ModelsProviderTls', () => {
  assert.ok(!/window\.fetch\s*=/.test(TLS_SOURCE), 'the TLS file must not replace window.fetch');
  assert.ok(!/\bfetch\s*=/.test(TLS_SOURCE.replace(/\/\/.*$/gm, '')), 'no fetch assignment of any kind');
  const providers = readFrontendSource('js/app/models-providers.js');
  const tab = readFrontendSource('js/app/models-tab.js');
  assert.equal((providers.match(/ModelsProviderTls\.showTestHint/g) || []).length, 2, 'add-provider and edit-provider test handlers');
  assert.equal((providers.match(/ModelsProviderTls\.showCaNotice/g) || []).length, 2, 'add-provider and edit-provider save handlers');
  assert.equal((tab.match(/ModelsProviderTls\.showTestHint/g) || []).length, 1, 'per-instance Test button handler');
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8'), /js\/app\/models-provider-tls\.js/);
});

test('noticeLines shows subject, issuer, expiry, the first 16 fingerprint characters and every warning', () => {
  const { win } = loadTlsWindow();
  const fp = 'AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AA:BB';
  const lines = win.ModelsProviderTls.noticeLines({
    subject: 'CN=leaf', issuer: 'CN=root', valid_to: '2026-10-01T00:00:00.000Z', fingerprint256: fp,
    warnings: ['This is a server certificate, not an authority. It expires on 2026-10-01T00:00:00.000Z.'],
  });
  const text = lines.join('\n');
  assert.match(text, /CN=leaf/);
  assert.match(text, /CN=root/);
  assert.match(text, /2026-10-01/);
  assert.ok(text.includes(fp.slice(0, 16)));
  assert.ok(!text.includes(fp.slice(0, 17)), 'only the first 16 fingerprint characters are shown');
  assert.match(text, /Warning: This is a server certificate/);
  assert.equal(win.ModelsProviderTls.noticeLines(null).length, 0);
});

test('showTestHint puts the hint beside the anchor as visible text', () => {
  const { win } = loadTlsWindow();
  const host = fakeEl('div');
  const anchor = fakeEl('span');
  host.appendChild(anchor);
  const hint = "This endpoint's certificate is signed by a private authority. Paste that authority's root certificate into the provider's CA certificate field.";
  win.ModelsProviderTls.showTestHint(hint, anchor);
  assert.ok(host.textContent.includes(hint));
  win.ModelsProviderTls.showTestHint('second', anchor);
  assert.ok(!host.textContent.includes('private authority'), 'a new hint replaces the old one');
  win.ModelsProviderTls.showTestHint(null, anchor); // no hint: no-op, no throw
});

test('showCaNotice renders under the certificate field, or floating when the dialog is closing', () => {
  const field = fakeEl('textarea');
  const holder = fakeEl('div');
  holder.appendChild(field);
  const { win, body } = loadTlsWindow({ byId: { 'new-provider-ca-cert': field } });
  const caCert = { subject: 'CN=leaf', issuer: 'CN=root', valid_to: '2026-10-01T00:00:00.000Z', fingerprint256: 'AB:CD:EF:01:23:45:67:89:AB', warnings: ['This is a server certificate, not an authority. It expires on 2026-10-01T00:00:00.000Z.'] };
  win.ModelsProviderTls.showCaNotice(caCert);
  assert.match(holder.textContent, /Warning: This is a server certificate/);
  assert.ok(holder.textContent.includes('AB:CD:EF:01:23:4'));
  assert.ok(!holder.textContent.includes('AB:CD:EF:01:23:45'), 'no more than 16 fingerprint characters');
  win.ModelsProviderTls.showCaNotice(caCert, true);
  assert.match(body.textContent, /Warning: This is a server certificate/);
});
