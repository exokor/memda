'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');
const PEPrivatePreferences = require('../public/js/pe-private-preferences');
const PEPrivateContentLifetime = require('../public/js/pe-private-content-lifetime');

const promptsPath = path.join(__dirname, '..', 'public', 'js', 'prompts.js');
const source = fs.readFileSync(promptsPath, 'utf8');
let netReliabilityApi;

function actualNetReliability() {
  if (netReliabilityApi) return netReliabilityApi;
  const reliabilitySource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'net-reliability.js'), 'utf8');
  const reliabilityWindow = { setTimeout, clearTimeout, AbortController };
  vm.runInNewContext(reliabilitySource, { window: reliabilityWindow });
  netReliabilityApi = reliabilityWindow.CTMNetReliability;
  return netReliabilityApi;
}

function sliceFunction(name) {
  const marker = `function ${name}(`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing ${name}`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = bodyStart; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

function createDeferred() {
  let resolve;
  let reject;
  let signalEntered;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  const entered = new Promise(done => { signalEntered = done; });
  return {
    promise,
    entered,
    start() { signalEntered(); },
    resolve,
    reject,
  };
}

function createOwnerRuntimeFixture() {
  const values = new Map();
  const storage = {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  let ownerGeneration = 1;
  let ownerSessionId = 'pe-bootstrap-owner';
  const manifest = { ok: true, instanceId: 'pe-bootstrap-same-instance',
    identity: { instanceId: 'pe-bootstrap-same-instance' } };
  // The private scope reads auth + manifest in ONE atomic request.
  const rawFetch = async url => url === '/api/auth/identity'
    ? { ok: true, json: async () => ({ ok: true, auth: {
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
      principal: { kind: 'owner' }, ownerSessionId, ownerGeneration,
    }, manifest }) }
    : { ok: true, json: async () => manifest };
  const window = {
    location: { origin: 'https://pe-bootstrap.example.test' },
    crypto: webcrypto,
    localStorage: storage,
  };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window,
    desktopAccess: {
      prepareDesktopAccess: async () => ({ mode: 'owner' }),
      getRawFetch: () => rawFetch,
      isMutationBlocked: () => false,
    },
    scopeApi: PrivateStateScope,
  });
  window.CTMRootPrivateAccess = runtime.createAccessFacade();
  return {
    runtime,
    window,
    setIdentity(id, generation) { ownerSessionId = id; ownerGeneration = generation; },
    async prepareNextOwner() {
      runtime.invalidate();
      ownerGeneration += 1;
      const lease = await runtime.prepare();
      assert.ok(lease, 'the actual Root runtime prepares a genuine owner lease');
      assert.equal(window.CTMRootPrivateAccess.isCurrent(lease), true);
      return lease;
    },
  };
}

async function loadBootstrap(overrides = {}) {
  const fixture = createOwnerRuntimeFixture();
  if (!overrides.unprepared) {
    const leaseA = await fixture.runtime.prepare();
    assert.ok(leaseA, 'bootstrap A starts under a prepared Root private lease');
  }
  const preferenceState = {
    editorMode: 'rich', mdSub: 'split', newSessionProvider: 'claude',
    collapsedLifecycle: new Set(), domainNavExpanded: false, expandedGroups: new Set(),
    childrenCache: {}, prompts: [], currentFolderId: null,
  };
  const pePreferences = PEPrivatePreferences.createPePrivatePreferences({
    state: preferenceState,
    getAccess: () => fixture.window.CTMRootPrivateAccess,
    document: { getElementById: () => null },
    applyEditorMode() {}, scheduleAutoSave() {}, promptRequest: async () => [],
    renderPromptList() {}, renderDomainNav() {}, showPromptActionError() {},
  });
  const calls = {
    folders: 0,
    prompts: 0,
    loading: 0,
    errors: 0,
    nonCritical: 0,
    auxiliaryOwners: [],
    settings: 0,
  };
  let failPrompts = !!overrides.failPrompts;
  const folderGates = overrides.folderGates
    || (overrides.holdFolders ? [createDeferred()] : []);
  const promptGates = overrides.promptGates || [];
  const timers = new Set();
  const pending = new Set();
  const elements = {
    'pe-prompt-list': {
      _html: '',
      classList: { contains: () => true },
      set innerHTML(value) { this._html = value; calls.loading += 1; },
      get innerHTML() { return this._html; },
    },
    'prompts-panel': { classList: { contains: () => true } },
  };
  const enterGate = (gates, index) => {
    const gate = gates[index];
    if (!gate) return Promise.resolve();
    gate.start();
    return gate.promise;
  };
  const recordAuxiliary = () => {
    calls.nonCritical += 1;
    calls.auxiliaryOwners.push(fixture.window.CTMRootPrivateAccess.capture());
    return Promise.resolve();
  };
  const context = {
    Promise,
    document: {
      getElementById(id) { return elements[id] || null; },
      hidden: false,
    },
    renderPaneError() { calls.errors += 1; },
    _pePreferences: pePreferences,
    setTimeout(callback, delay) {
      const timer = { callback, delay };
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); },
    loadFolders() {
      const index = calls.folders++;
      return enterGate(folderGates, index);
    },
    loadPrompts() {
      const index = calls.prompts++;
      const gate = promptGates[index];
      if (gate) { gate.start(); return gate.promise; }
      return failPrompts ? Promise.reject(new Error('deferred')) : Promise.resolve();
    },
    loadHarvestStats: recordAuxiliary,
    loadPatternSuggestions: recordAuxiliary,
    loadDomainStatsAndMaybeAutoTag: recordAuxiliary,
    loadPromptEditorSettings() { calls.settings += 1; return Promise.resolve(); },
  };

  const contentWindow = Object.assign(Object.create(fixture.window), {
    AbortController,
    setTimeout: context.setTimeout,
    clearTimeout: context.clearTimeout,
  });
  context._peContentLifetime = PEPrivateContentLifetime.create({
    window: contentWindow,
    getAccess: () => fixture.window.CTMRootPrivateAccess,
    getPreferenceOwner: () => pePreferences.ensureOwner(),
    state: preferenceState,
    document: context.document,
    api: requestPath => requestPath,
    reliability: actualNetReliability(),
    fetchFn: async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    renderFolderTree() {}, renderPromptList() {}, invalidateSearchCache() {},
  });

  vm.runInNewContext(
    [
      sliceFunction('ensurePePreferenceOwner'),
      sliceFunction('_promptPanelIsActive'),
      sliceFunction('renderPromptListLoading'),
      sliceFunction('_promptLoadErrorDetail'),
      sliceFunction('schedulePeBootstrapAutoRetry'),
      sliceFunction('ensureDataLoaded'),
      sliceFunction('invalidateData'),
      'this.api = {',
      '  ensureDataLoaded,',
      '  invalidateData,',
      '  state: () => _peContentLifetime.bootstrapSnapshot(),',
      '};',
      'const _pePreferences = this._pePreferences;',
      'const _peContentLifetime = this._peContentLifetime;',
    ].join('\n'),
    context,
  );

  function track(promise) {
    pending.add(promise);
    promise.then(() => pending.delete(promise), () => pending.delete(promise));
    return promise;
  }
  return {
    api: context.api,
    calls,
    fixture,
    pePreferences,
    gates: { folders: folderGates, prompts: promptGates },
    timers,
    ensureDataLoaded: () => track(context.api.ensureDataLoaded()),
    releaseFolders() { folderGates[0]?.resolve(); },
    async prepareNextOwner() { return fixture.prepareNextOwner(); },
    fireTimer(timer) {
      if (!timers.delete(timer)) return false;
      timer.callback();
      const active = context.api.state().promise;
      if (active) track(active);
      return true;
    },
    setFailPrompts(value) { failPrompts = value; },
    async cleanup() {
      for (const gate of [...folderGates, ...promptGates]) gate.resolve?.();
      context.api.invalidateData();
      const active = new Set(pending);
      const current = context.api.state().promise;
      if (current) active.add(current);
      await Promise.allSettled(active);
      fixture.runtime.invalidate();
    },
  };
}

test('failed critical bootstrap leaves the success latch unset and a second activation retries', async t => {
  const harness = await loadBootstrap({ failPrompts: true });
  t.after(() => harness.cleanup());
  await harness.ensureDataLoaded();
  assert.equal(harness.api.state().done, false);
  assert.equal(harness.calls.errors, 1);
  assert.equal(harness.calls.prompts, 1);

  harness.setFailPrompts(false);
  await harness.ensureDataLoaded();
  assert.equal(harness.api.state().done, true);
  assert.equal(harness.calls.prompts, 2);
});

test('automatic bootstrap retry preserves the owned 1500-to-10000 millisecond backoff', async t => {
  const harness = await loadBootstrap({ failPrompts: true });
  t.after(() => harness.cleanup());
  const expectedDelays = [1500, 3000, 6000, 10000, 10000];
  const observedDelays = [];

  await harness.ensureDataLoaded();
  for (let index = 0; index < expectedDelays.length; index += 1) {
    const timer = harness.timers.values().next().value;
    assert.ok(timer, `retry ${index + 1} owns a timer`);
    observedDelays.push(timer.delay);
    if (index < expectedDelays.length - 1) {
      assert.equal(harness.fireTimer(timer), true);
      const retryPromise = harness.api.state().promise;
      assert.ok(retryPromise, 'the timer starts a bootstrap under its original owner generation');
      await retryPromise;
    }
  }

  assert.deepEqual(observedDelays, expectedDelays);
  assert.equal(harness.calls.errors, expectedDelays.length);
});

test('successful bootstrap latches, repeat activations do not fetch, and invalidate re-arms it', async t => {
  const harness = await loadBootstrap();
  t.after(() => harness.cleanup());
  await harness.ensureDataLoaded();
  await harness.ensureDataLoaded();
  assert.equal(harness.api.state().done, true);
  assert.equal(harness.calls.folders, 1);
  assert.equal(harness.calls.prompts, 1);

  harness.api.invalidateData();
  await harness.ensureDataLoaded();
  assert.equal(harness.calls.folders, 2);
  assert.equal(harness.calls.prompts, 2);
});

test('concurrent bootstrap calls share one in-flight request', async t => {
  const harness = await loadBootstrap({ holdFolders: true });
  t.after(() => harness.cleanup());
  const first = harness.ensureDataLoaded();
  const second = harness.ensureDataLoaded();
  assert.equal(first, second);
  await harness.gates.folders[0].entered;
  assert.equal(harness.calls.folders, 1);
  assert.equal(harness.calls.prompts, 1);

  harness.releaseFolders();
  await first;
  assert.equal(harness.api.state().done, true);
});

test('a retired A bootstrap cannot complete over or clear a genuine same-instance B bootstrap', async t => {
  const foldersA = createDeferred();
  const promptsA = createDeferred();
  const foldersB = createDeferred();
  const promptsB = createDeferred();
  const harness = await loadBootstrap({
    folderGates: [foldersA, foldersB],
    promptGates: [promptsA, promptsB],
  });
  let aPromise;
  let bPromise;
  t.after(async () => {
    await harness.cleanup();
    await Promise.allSettled([aPromise, bPromise].filter(Boolean));
  });

  aPromise = harness.ensureDataLoaded();
  await Promise.all([foldersA.entered, promptsA.entered]);
  const ownerA = harness.fixture.window.CTMRootPrivateAccess.capture();
  assert.ok(ownerA, 'A captures the actual prepared Root lease');
  assert.ok(harness.pePreferences.ensureOwner(), 'actual PE preference ownership is prepared for A');

  const ownerB = await harness.prepareNextOwner();
  assert.ok(ownerB, 'B uses a new genuine lease for the same authenticated instance');
  assert.notEqual(ownerB, ownerA);
  assert.equal(harness.fixture.window.CTMRootPrivateAccess.isCurrent(ownerB), true);
  assert.equal(harness.fixture.window.CTMRootPrivateAccess.isCurrent(ownerA), false);
  assert.ok(harness.pePreferences.ensureOwner(), 'actual PE preference ownership is prepared for B');
  bPromise = harness.ensureDataLoaded();
  await Promise.all([foldersB.entered, promptsB.entered]);
  const bStarted = { folders: harness.calls.folders, prompts: harness.calls.prompts, settings: harness.calls.settings };
  const loadingBeforeASettles = harness.calls.loading;
  const settingsBeforeASettles = harness.calls.settings;

  foldersA.resolve();
  promptsA.resolve();
  await aPromise;
  const afterA = {
    done: harness.api.state().done,
    promiseStillB: harness.api.state().promise === bPromise,
    inFlight: harness.api.state().inFlight,
    auxiliaryCalls: harness.calls.nonCritical,
    errors: harness.calls.errors,
    loadingCalls: harness.calls.loading,
    settingsCalls: harness.calls.settings,
    auxiliaryOwnersAreB: harness.calls.auxiliaryOwners.every(lease => lease === ownerB),
  };

  foldersB.resolve();
  promptsB.resolve();
  await bPromise;

  assert.deepEqual(bStarted, { folders: 2, prompts: 2, settings: 2 },
    'B must start independent critical work and its own pre-critical settings loader instead of sharing retired A’s Promise');
  assert.deepEqual(afterA, {
    done: false,
    promiseStillB: true,
    inFlight: true,
    auxiliaryCalls: 0,
    errors: 0,
    loadingCalls: loadingBeforeASettles,
    settingsCalls: settingsBeforeASettles,
    auxiliaryOwnersAreB: true,
  }, 'A completion cannot set B done, launch auxiliary work, render error, or clear B in-flight state');
  assert.equal(harness.api.state().done, true, 'the independent current B bootstrap remains positive');
  assert.equal(harness.calls.folders, 2);
  assert.equal(harness.calls.prompts, 2);
  assert.equal(harness.calls.nonCritical, 3, 'only B launches the harvest, pattern, and domain post-critical readers');
  assert.ok(harness.calls.auxiliaryOwners.every(lease => lease === ownerB));
});

test('a stale A critical failure cannot render B error or install a retry that bootstraps B', async t => {
  const foldersA = createDeferred();
  const promptsA = createDeferred();
  const harness = await loadBootstrap({ folderGates: [foldersA], promptGates: [promptsA] });
  let aPromise;
  let retryPromise;
  t.after(async () => {
    await harness.cleanup();
    await Promise.allSettled([aPromise, retryPromise].filter(Boolean));
  });

  aPromise = harness.ensureDataLoaded();
  await Promise.all([foldersA.entered, promptsA.entered]);
  const ownerB = await harness.prepareNextOwner();
  assert.ok(ownerB, 'the unchanged instance is prepared under a fresh genuine B lease');
  const loadingBeforeFailure = harness.calls.loading;
  foldersA.resolve();
  promptsA.reject(new Error('stale A critical loader failure'));
  await aPromise;

  const retry = harness.timers.values().next().value;
  const errorCount = harness.calls.errors;
  const retryWasInstalled = !!retry;
  if (retry) {
    harness.fireTimer(retry);
    retryPromise = harness.api.state().promise;
  }
  const bCriticalCallsAfterRetry = { folders: harness.calls.folders, prompts: harness.calls.prompts };
  if (retryPromise) await retryPromise;

  assert.equal(errorCount, 0, 'retired A cannot render a bootstrap error into current B');
  assert.equal(harness.calls.loading, loadingBeforeFailure,
    'retired A cannot paint a loading state after B is prepared');
  assert.equal(retryWasInstalled, false, 'retired A cannot schedule an automatic bootstrap retry');
  assert.deepEqual(bCriticalCallsAfterRetry, { folders: 1, prompts: 1 },
    'no A-installed timer can later start critical bootstrap work under B');
  assert.equal(harness.calls.nonCritical, 0);
  assert.equal(harness.api.state().done, false);
});

test('a raw authenticated identity change without UI reprepare retires the held bootstrap', async t => {
  const folders = createDeferred();
  const prompts = createDeferred();
  const harness = await loadBootstrap({ folderGates: [folders], promptGates: [prompts] });
  let pending;
  t.after(async () => {
    await harness.cleanup();
    await Promise.allSettled([pending].filter(Boolean));
  });
  pending = harness.ensureDataLoaded();
  await Promise.all([folders.entered, prompts.entered]);
  harness.fixture.setIdentity('different-owner-without-reprepare', 2);
  folders.resolve();
  prompts.resolve();
  await pending;

  assert.equal(harness.api.state().done, false);
  assert.equal(harness.calls.errors, 0);
  assert.equal(harness.calls.nonCritical, 0);
  assert.equal(harness.timers.size, 0);
});

test('unprepared Root access fails closed without bootstrapping private PE data', async t => {
  const harness = await loadBootstrap({ unprepared: true });
  t.after(() => harness.cleanup());

  assert.equal(await harness.ensureDataLoaded(), false);
  assert.equal(harness.calls.folders, 0);
  assert.equal(harness.calls.prompts, 0);
  assert.equal(harness.calls.loading, 0);
  assert.equal(harness.calls.errors, 0);
  assert.equal(harness.api.state().done, false);
});

test('an older same-owner bootstrap finalizer cannot clear the replacement generation', async t => {
  const foldersA = createDeferred();
  const promptsA = createDeferred();
  const foldersB = createDeferred();
  const promptsB = createDeferred();
  const harness = await loadBootstrap({
    folderGates: [foldersA, foldersB], promptGates: [promptsA, promptsB],
  });
  let aPromise;
  let bPromise;
  t.after(async () => {
    await harness.cleanup();
    await Promise.allSettled([aPromise, bPromise].filter(Boolean));
  });

  aPromise = harness.ensureDataLoaded();
  await Promise.all([foldersA.entered, promptsA.entered]);
  harness.api.invalidateData(true);
  bPromise = harness.ensureDataLoaded();
  await Promise.all([foldersB.entered, promptsB.entered]);
  foldersA.resolve();
  promptsA.resolve();
  await aPromise;
  const afterA = harness.api.state();

  foldersB.resolve();
  promptsB.resolve();
  await bPromise;

  assert.equal(afterA.done, false);
  assert.equal(afterA.promise, bPromise);
  assert.equal(afterA.inFlight, true);
  assert.equal(harness.api.state().done, true);
  assert.equal(harness.calls.nonCritical, 3);
});
