'use strict';
// @test-inputs: ../../../public/js/net-reliability.js ../../../public/js/prompts.js
const S = require('../state');
const assert = require('node:assert');
const fs = require('node:fs');
const pathModule = require('node:path');
const vm = require('node:vm');


function actualNetReliability() {
  if (S.netReliabilityApi) return S.netReliabilityApi;
  const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'net-reliability.js'), 'utf8');
  const netWindow = { setTimeout, clearTimeout, AbortController };
  vm.runInNewContext(source, { window: netWindow });
  S.netReliabilityApi = netWindow.CTMNetReliability;
  return S.netReliabilityApi;
}

function createPreferenceRuntimeFixture(ownerSessionId, ownerGeneration) {
  const values = new Map();
  const storage = {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  let identity = { ownerSessionId, ownerGeneration };
  let authFetchHook = null;
  let authVerificationCount = 0;
  // The private scope reads auth + manifest in ONE atomic request.
  const fetch = async url => url === '/api/auth/identity'
    ? (async () => {
      authVerificationCount += 1;
      if (authFetchHook) await authFetchHook(authVerificationCount);
      return { ok: true, json: async () => ({ ok: true, auth: {
      authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
      principal: { kind: 'owner' }, ...identity,
      }, manifest: { ok: true, instanceId: 'pe-preferences-instance',
        identity: { instanceId: 'pe-preferences-instance' } } }) };
    })()
    : { ok: true, json: async () => ({ ok: true, instanceId: 'pe-preferences-instance', identity: { instanceId: 'pe-preferences-instance' } }) };
  const window = { location: { origin: 'https://pe-preferences.example.test' }, crypto: S.webcrypto, localStorage: storage };
  const runtime = S.RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window,
    desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => fetch, isMutationBlocked: () => false },
    scopeApi: S.PrivateStateScope,
  });
  return { runtime, window, storage, values,
    setIdentity: (id, generation) => { identity = { ownerSessionId: id, ownerGeneration: generation }; },
    setAuthVerificationHook: hook => { authFetchHook = hook; },
    authVerificationCount: () => authVerificationCount,
    resetAuthVerificationCount: () => { authVerificationCount = 0; } };
}

function installPePreferenceClosures(source, fixture, state, names, globals = {}, setup = '') {
  const functions = new Map(S.functionSpans(source).map(span => [span.name, span.text]));
  const helperNames = ['ensurePePreferenceOwner', 'writePePreference'];
  for (const name of [...helperNames, ...names]) assert.ok(functions.has(name), `production ${name} exists`);
  const context = vm.createContext({
    window: fixture.window,
    peState: state,
    document: { getElementById: () => null, querySelectorAll: () => [], removeEventListener() {}, ...globals.document },
    applyEditorMode() {}, scheduleAutoSave() {}, renderPromptList() {}, renderDomainNav() {},
    promptRequest: async () => [], API: path => path, fetch: async () => ({ json: async () => [] }),
    loadPrompts: async () => {}, openPrompt: async () => {}, toast() {},
    hideUngroupZone() {}, endDragVisual() {}, onDragMouseMove() {}, showPromptActionError() {},
    ...globals,
  });
  assert.equal(typeof S.PEPrivatePreferences.createPePrivatePreferences, 'function');
  context._pePreferences = S.PEPrivatePreferences.createPePrivatePreferences({
    state,
    getAccess: () => context.window.CTMRootPrivateAccess,
    document: context.document,
    applyEditorMode: (...args) => context.applyEditorMode(...args),
    scheduleAutoSave: (...args) => context.scheduleAutoSave(...args),
    flushMdRender: (...args) => context._flushMdRender?.(...args) ?? null,
    richEditorHtml: (...args) => context._richEditorHtml?.(...args) ?? '',
    htmlToMarkdown: (...args) => context.htmlToMarkdown?.(...args) ?? '',
    markdownToHtml: (...args) => context.markdownToHtml?.(...args) ?? '',
    getMdRenderedText: () => context._mdRenderedText ?? null,
    promptRequest: (...args) => context.promptRequest(...args),
    renderPromptList: (...args) => context.renderPromptList(...args),
    showPromptActionError: (...args) => context.showPromptActionError(...args),
    renderDomainNav: (...args) => context.renderDomainNav(...args),
    renderFolderTree: (...args) => context.renderFolderTree?.(...args),
    applySettingsZoom: (...args) => context.applySettingsZoom?.(...args),
    applySettingsFont: (...args) => context.applySettingsFont?.(...args),
    formatTimeAgo: (...args) => context.formatTimeAgo?.(...args) || 'just now',
    escapeHtml: value => context.escHtml ? context.escHtml(value) : String(value),
    loadPrompts: bootstrapContext => context.loadPrompts(bootstrapContext),
  });
  const lifetimeWindow = Object.assign(Object.create(fixture.window), {
    AbortController: globals.noAbortController ? undefined : globals.abortController || AbortController,
    setTimeout: globals.lifetimeSetTimeout || globals.setTimeout || setTimeout,
    clearTimeout: globals.lifetimeClearTimeout || globals.clearTimeout || clearTimeout,
  });
  context._peContentLifetime = S.PEPrivateContentLifetime.create({
    window: lifetimeWindow,
    getAccess: () => context.window.CTMRootPrivateAccess,
    getPreferenceOwner: () => context.ensurePePreferenceOwner(),
    state,
    document: context.document,
    api: path => path,
    reliability: actualNetReliability(),
    reportCleanupFailure: phase => globals.reportCleanupFailure?.(phase),
    fetchFn: async (url, init) => {
      if (typeof globals.fetchFn === 'function') return globals.fetchFn(url, init);
      const value = await context.reliableJsonFetch(url, init);
      if (value && typeof value.text === 'function') return value;
      return jsonResponse(value);
    },
    renderFolderTree: (...args) => context.renderFolderTree?.(...args),
    renderPromptList: (...args) => context.renderPromptList(...args),
    invalidateSearchCache: (...args) => context._invalidateSearchCache?.(...args),
    applySettingsZoom: (...args) => context.applySettingsZoom?.(...args),
    applySettingsFont: (...args) => context.applySettingsFont?.(...args),
    editorActions: {
      shouldPreserveActivePromptEditor: (...args) => context.shouldPreserveActivePromptEditor?.(...args) === true,
      flushMarkdown: () => context._flushMdRender?.(),
      cleanPastedHtml: (...args) => context.cleanPastedHtml?.(...args) ?? args[0],
      sanitizeEditorHtml: html => context.DOMPurify?.sanitize(html) ?? html,
      showPromptActionError: (...args) => context.showPromptActionError?.(...args),
      showView: (...args) => context.showView?.(...args),
      htmlToMarkdown: (...args) => context.htmlToMarkdown?.(...args) ?? String(args[0] || ''),
      applyEditorMode: (...args) => context.applyEditorMode?.(...args),
      richVarChipsDecorate: (...args) => context._richVarChipsDecorate?.(...args),
      renderTags: (...args) => context.renderTags?.(...args),
      updateWordCount: (...args) => context.updateWordCount?.(...args),
      updateStatusBar: (...args) => context.updateStatusBar?.(...args),
      updateUsageBadge: (...args) => context.updateUsageBadge?.(...args),
      renderPromptList: (...args) => context.renderPromptList(...args),
      renderChildrenPanel: (...args) => context.renderChildrenPanel?.(...args),
      filterVisibleItems: (...args) => context._filterVisibleItems?.(...args),
      deepSearchDebounced: (...args) => context._deepSearchDebounced?.(...args),
      setupImageHandlers: (...args) => context.setupImageHandlers?.(...args),
      cursorNavigationActive: () => context._cursorNavActive === true,
      recordCursorPosition: (...args) => context.recordCursorPosition?.(...args),
      updateHash: () => context.peState.onHashUpdate?.(),
      refreshSidekick: (...args) => context.refreshSidekick?.(...args),
      getMarkdownRenderedText: () => context._mdRenderedText ?? null,
      renderMarkdownSnapshot: (...args) => context._renderMdSnapshot?.(...args),
      readRichEditorHtml: (...args) => context._richEditorHtml?.(...args) ?? '',
      savedTime: () => '10:00 PM',
    },
    formatTimeAgo: (...args) => context.formatTimeAgo?.(...args) || 'just now',
    escapeHtml: value => context.escHtml ? context.escHtml(value) : String(value),
    loadPrompts: bootstrapContext => context.loadPrompts(bootstrapContext),
  });
  const functionCode = [...helperNames, ...names].map(name => functions.get(name)).join('\n');
  const exports = names.map(name => `this[${JSON.stringify(name)}] = ${name};`).join('\n');
  vm.runInContext(`${setup}\n${functionCode}\nconst _pePreferences = this._pePreferences;\n`
    + `const _peContentLifetime = this._peContentLifetime;\n`
    + `this.ensurePePreferenceOwner = ensurePePreferenceOwner;\n${exports}`, context);
  return context;
}

function createPreferenceTestState(prompts = []) {
  return { editorMode: 'rich', mdSub: 'split', newSessionProvider: 'claude',
    collapsedLifecycle: new Set(), domainNavExpanded: false, expandedGroups: new Set(),
    childrenCache: {}, prompts, currentFolderId: null };
}

function createHeldNativeJsonResponse(value) {
  let controller;
  let started;
  let released = false;
  const bodyStarted = new Promise((resolve) => { started = resolve; });
  const response = new Response(new ReadableStream({
    start(streamController) { controller = streamController; },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  response.abortHeldBody = () => {
    if (released) return false;
    released = true;
    try { controller.error(new Error('controlled native response aborted')); return true; }
    catch (_) { return false; }
  };
  const nativeText = response.text.bind(response);
  response.text = () => {
    started();
    return nativeText();
  };
  return {
    response,
    bodyStarted,
    markBodyStarted: started,
    release(nextValue = value) {
      if (released) return false;
      released = true;
      try {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(nextValue)));
        controller.close();
        return true;
      } catch (_) { return false; }
    },
  };
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status, headers: { 'content-type': 'application/json' },
  });
}

function createPromptDeleteCausalHarness(fixture, kind) {
  const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
  const state = createPreferenceTestState([{ id: 7, child_count: 0 }]);
  state.currentFolderId = 42;
  state.currentPromptId = 7;
  state.activeSessions = [];
  state.childrenCache = {};
  const effects = { confirms: [], promptsDeleted: [], hashes: 0, renders: [], toasts: [], errors: [] };
  const requests = [];
  const nodes = Object.fromEntries(['pe-meta-bar', 'pe-editor-toolbar', 'pe-editor-wrapper', 'pe-editor-empty',
    'pe-prompt-title-input', 'pe-prompt-context-type', 'pe-lifecycle-select', 'pe-editor', 'pe-star-btn',
    'pe-md-input', 'pe-prompt-search', 'pe-status-saved', 'qp-prompt-select',
    'pe-select-mode-btn', 'pe-bulk-bar', 'pe-select-count', 'pe-select-all'].map(id => [id, {
    style: {}, checked: false, classList: { add() {}, remove() {} }, textContent: '', value: '',
    innerHTML: '', innerText: '', querySelector: () => null,
  }]));
  const document = { getElementById: id => nodes[id] || null, querySelectorAll: () => [], querySelector: () => null };
  const controlledFetch = async (path, options = {}, via) => {
    path = path.replace(/^\/api/, '');
    requests.push({ path, method: options.method || 'GET', via });
    if (typeof fixture.handleFetch === 'function') return fixture.handleFetch(path, options);
    return jsonResponse(path.startsWith('/queue-linked-prompts/') ? { totalCount: 0, linked: [] } : []);
  };
  const directFetch = (url, options = {}) => controlledFetch(
    new URL(url, 'https://pe-delete.example.test').pathname, options, 'direct');
  const context = installPePreferenceClosures(source, fixture, state,
    ['deleteFolderItem', 'deletePromptItem', 'deleteSelected', 'togglePromptSelect', 'updateSelectCount', 'exitSelectMode', 'promptRequest', 'openPrompt'], {
      document,
      fetch: directFetch,
      fetchFn: (url, options = {}) => controlledFetch(
        new URL(url, 'https://pe-delete.example.test').pathname, options, 'content'),
      reliableJsonFetch: async (url, options = {}) => {
        const response = await directFetch(url, options);
        const body = await response.text();
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return body ? JSON.parse(body) : null;
      },
      confirm: message => { effects.confirms.push(message); effects.beforeConfirm?.(); return true; },
      toast: (...args) => effects.toasts.push(args),
      loadFolders: async () => { effects.renders.push('folders'); },
      loadPrompts: async () => { effects.renders.push('prompts'); },
      renderPromptList: () => { effects.renders.push('list'); },
      showPromptActionError: (action, error) => effects.errors.push([action, error?.message || String(error)]),
    }, 'let _selectMode = false; const _selected = new Set(); let _selectionGeneration = 0; let _openPromptSeq = 0; let _cursorNavActive = false;');
  state.onPromptDeleted = id => effects.promptsDeleted.push(id);
  state.onHashUpdate = () => { effects.hashes += 1; };
  return { context, state, effects, requests, nodes, kind };
}

function makeHeldNativeJson(value) {
  const held = createHeldNativeJsonResponse(value);
  const nativeJson = held.response.json.bind(held.response);
  held.response.json = () => { held.markBodyStarted(); return nativeJson(); };
  return held;
}

function createPromptImportBackupHarness(fixture, state, functionNames, options = {}) {
  const effects = {
    toasts: [], errors: [], paneErrors: [], confirmations: [], prompts: [],
    conversationReloads: 0, backupReloads: 0, reloads: 0,
    timersScheduled: [], timersExecuted: [], timersCleared: [], statusWrites: [],
  };
  const backupStatus = {
    style: {}, _textContent: '',
    get textContent() { return this._textContent; },
    set textContent(value) {
      this._textContent = String(value);
      effects.statusWrites.push(this._textContent);
    },
  };
  const nodes = {
    'pe-conv-list': { innerHTML: '', style: {} },
    'pe-backup-list': { innerHTML: '', style: {} },
    'pe-backup-status': backupStatus,
  };
  const requests = [];
  const requestWaiters = [];
  const timers = new Map();
  let nextTimerId = 0;
  const fixtureFetch = async (input, init = {}) => {
    const url = new URL(String(input), fixture.window.location.origin);
    const request = {
      path: url.pathname + url.search,
      method: String(init.method || 'GET').toUpperCase(),
      body: typeof init.body === 'string' ? init.body : null,
    };
    requests.push(request);
    for (let index = requestWaiters.length - 1; index >= 0; index--) {
      const waiter = requestWaiters[index];
      if (requests.length > waiter.after && request.method === waiter.method && request.path === waiter.path) {
        requestWaiters.splice(index, 1);
        waiter.resolve(request);
      }
    }
    if (typeof options.respond === 'function') return options.respond(request, requests.length);
    return jsonResponse({});
  };
  const reliable = actualNetReliability().create({
    fetchFn: fixtureFetch,
    sleep: async () => { throw new Error('unexpected retry delay in Prompt Editor import/backup fixture'); },
    random: () => 0,
    now: () => 0,
  });
  const promptAnswers = Array.isArray(options.promptAnswers) ? options.promptAnswers.slice() : [];
  const confirmAnswers = Array.isArray(options.confirmAnswers) ? options.confirmAnswers.slice() : [];
  const timerQueue = {
    setTimeout(callback, delay) {
      const id = ++nextTimerId;
      timers.set(id, { callback, delay });
      effects.timersScheduled.push({ id, delay });
      return id;
    },
    clearTimeout(id) {
      if (timers.delete(id)) effects.timersCleared.push(id);
    },
    async advanceAll() {
      const pending = [...timers.entries()];
      for (const [id, timer] of pending) {
        if (!timers.delete(id)) continue;
        effects.timersExecuted.push({ id, delay: timer.delay });
        await timer.callback();
      }
    },
    clearAll() { timers.clear(); },
  };
  const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
  const names = [...new Set(['promptRequest', 'peConversationPaneTargetIds', 'peTimeAgo', ...functionNames])];
  if (options.currentView) state.currentView = options.currentView;
  const context = installPePreferenceClosures(source, fixture, state, names, {
    document: { getElementById: id => nodes[id] || null, querySelectorAll: () => [], querySelector: () => null },
    API: endpoint => endpoint,
    escHtml: S.escapeHtml,
    fetch: fixtureFetch,
    fetchFn: fixtureFetch,
    reliableJsonFetch: reliable.reliableJsonFetch,
    reportCleanupFailure: options.reportCleanupFailure,
    toast: (...args) => effects.toasts.push(args),
    prompt: (...args) => {
      effects.prompts.push(args);
      return promptAnswers.length ? promptAnswers.shift() : 'fixture label';
    },
    confirm: message => {
      effects.confirmations.push(String(message));
      return confirmAnswers.length ? confirmAnswers.shift() : true;
    },
    loadConversations: async () => { effects.conversationReloads += 1; },
    loadBackups: async () => { effects.backupReloads += 1; },
    showPromptActionError: (action, error) => effects.errors.push([action, error?.message || String(error)]),
    renderPaneError: (container, spec) => effects.paneErrors.push([container?.id || '', spec?.title || '']),
    location: { reload: () => { effects.reloads += 1; } },
    setTimeout: timerQueue.setTimeout,
    clearTimeout: timerQueue.clearTimeout,
  });
  const backupLoadPromises = [];
  const childPromises = Object.create(null);
  if (functionNames.includes('loadBackups')) {
    const originalLoadBackups = context.loadBackups;
    context.loadBackups = (...args) => {
      const promise = originalLoadBackups(...args);
      backupLoadPromises.push(promise);
      return promise;
    };
    childPromises.loadBackups = backupLoadPromises;
  }
  if (functionNames.includes('loadConversations')) {
    const originalLoadConversations = context.loadConversations;
    const observed = childPromises.loadConversations = [];
    context.loadConversations = (...args) => {
      const promise = originalLoadConversations(...args);
      observed.push(promise);
      promise.catch(() => {});
      return promise;
    };
  }
  return {
    context, nodes, effects, requests, fixtureFetch, timerQueue, backupLoadPromises, childPromises,
    waitForRequest(method, requestPath, after = requests.length) {
      const existing = requests.slice(after).find(request => request.method === method && request.path === requestPath);
      if (existing) return Promise.resolve(existing);
      return new Promise(resolve => requestWaiters.push({ method, path: requestPath, after, resolve }));
    },
  };
}

async function preparePromptImportBackupOwner(fixture, context, sessionId, generation, targetIds) {
  fixture.setIdentity(sessionId, generation);
  const lease = await fixture.runtime.prepare();
  fixture.window.CTMRootPrivateAccess = fixture.runtime.createAccessFacade();
  assert.ok(lease && fixture.window.CTMRootPrivateAccess.capture() === lease,
    'the actual Root runtime owns this prepared test session');
  const preferenceOwner = context.ensurePePreferenceOwner();
  assert.ok(preferenceOwner?.isCurrent(), 'the actual Prompt Editor preference owner matches the Root lease');
  const actionContext = context._peContentLifetime.captureActionContext(targetIds);
  assert.ok(actionContext, 'the actual Prompt Editor content lifetime captures an action context');
  assert.equal(await context._peContentLifetime.verifyActionContext(actionContext), true);
  return { lease, preferenceOwner, actionContext };
}

function observePromptImportBackupAction(promise) {
  return Promise.resolve(promise).then(
    value => ({ status: 'fulfilled', value }),
    error => ({ status: 'rejected', error }),
  );
}

function setPromptImportBackupOwnerSentinels(harness, kind) {
  if (kind === 'import') {
    harness.nodes['pe-conv-list'].innerHTML = 'B current conversations';
    return { conversations: harness.nodes['pe-conv-list'].innerHTML };
  }
  harness.nodes['pe-backup-list'].innerHTML = 'B current backups';
  harness.nodes['pe-backup-status'].textContent = 'B backup status';
  return {
    backups: harness.nodes['pe-backup-list'].innerHTML,
    status: harness.nodes['pe-backup-status'].textContent,
  };
}

function assertPromptImportBackupOwnerSentinels(harness, kind, sentinels) {
  if (kind === 'import') {
    assert.equal(harness.nodes['pe-conv-list'].innerHTML, sentinels.conversations);
    return;
  }
  assert.equal(harness.nodes['pe-backup-list'].innerHTML, sentinels.backups);
  assert.equal(harness.nodes['pe-backup-status'].textContent, sentinels.status);
}

function promptImportBackupStateTargets(kind) {
  return kind === 'import'
    ? ['pe-conv-list']
    : ['pe-backup-list', 'pe-backup-status'];
}

function createPromptEditorActionHarness(fixture, state, promptResponse, options = {}) {
  const effects = { views: [], flushes: 0, tags: 0, renders: 0, hashes: 0, saved: [], errors: [] };
  let nextTimer = 9000;
  const timers = new Map();
  const clearedTimers = [];
  const helperRequests = [];
  const directRequests = [];
  const nodes = {
    'pe-meta-bar': { style: { display: 'none' } },
    'pe-editor-toolbar': { style: { display: 'none' } },
    'pe-editor-wrapper': { style: { display: 'none' }, innerHTML: '' },
    'pe-editor-empty': { style: { display: 'block' } },
    'pe-prompt-title-input': { value: '' },
    'pe-prompt-context-type': { value: '' },
    'pe-lifecycle-select': { value: '' },
    'pe-editor': { style: {}, innerHTML: '', innerText: '' },
    'pe-star-btn': { innerHTML: '', style: {} },
    'pe-md-input': { value: '' },
    'pe-prompt-search': { value: '' },
    'pe-status-saved': { textContent: '' },
    'qp-prompt-select': { value: '', querySelector: () => null },
  };
  const document = {
    getElementById: id => nodes[id] || null,
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  const source = fs.readFileSync(pathModule.join(S.__dirname, '..', 'public', 'js', 'prompts.js'), 'utf8');
  const context = installPePreferenceClosures(source, fixture, state,
    ['openPrompt', 'saveCurrentPrompt', ...(options.actualRenderTags ? ['renderTags'] : [])], {
      document,
      escHtml: value => String(value),
      promptRequest: async (path, options) => {
        directRequests.push({ path, options });
        return readPromptActionResponse(await promptResponse(path, options));
      },
      fetchFn: async (url, options) => {
        const path = new URL(url, 'https://pe-actions.example.test').pathname;
        helperRequests.push({ path, options });
        const response = await promptResponse(path, options);
        if (options?.signal && typeof response?.abortHeldBody === 'function') {
          options.signal.addEventListener('abort', () => response.abortHeldBody(), { once: true });
        }
        return response;
      },
      shouldPreserveActivePromptEditor: () => false,
      showPromptActionError: (action, error) => effects.errors.push([action, error]),
      showView: view => effects.views.push(view),
      _flushMdRender: () => { effects.flushes += 1; },
      cleanPastedHtml: html => html,
      htmlToMarkdown: html => String(html || ''),
      applyEditorMode() {},
      _richVarChipsDecorate() {},
      renderTags: () => { effects.tags += 1; },
      updateWordCount() {},
      updateStatusBar() {},
      updateUsageBadge() {},
      renderPromptList: () => { effects.renders += 1; },
      _filterVisibleItems() {},
      _deepSearchDebounced() {},
      setupImageHandlers() {},
      recordCursorPosition() {},
      refreshSidekick() {},
      _richEditorHtml: () => '<p>fixture editor html</p>',
      setTimeout: (callback, delay) => {
        const id = ++nextTimer;
        timers.set(id, { callback, delay });
        return id;
      },
      clearTimeout: id => { clearedTimers.push(id); timers.delete(id); },
    }, 'let _openPromptSeq = 0; let _cursorNavActive = false;');
  return { context, nodes, effects, timers, clearedTimers, helperRequests, directRequests };
}

async function installSeededEditorView(harness, promptId) {
  const lifetime = harness.context._peContentLifetime;
  const context = lifetime.captureEditorContext('open', promptId);
  assert.ok(context, 'the test seeds an editor view only under a captured Root owner');
  assert.equal(await lifetime.verifyEditorContext(context), true);
  assert.ok(lifetime.installEditorView(context));
  assert.equal(lifetime.editorContextCurrent(context), true);
}

async function readPromptActionResponse(response) {
  const text = await response.text();
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return text ? JSON.parse(text) : null;
}

// Minimal fake DOM: the list node parses its own innerHTML into fake buttons, each of which
// records its data-* attributes and any click listeners bound by the module under test.
function createFakeDom() {
  const calls = { restore: [], delete: [] };
  const win = {
    PE: {
      restoreFromBackup(name) { calls.restore.push(name); return Promise.resolve(true); },
      deleteBackupItem(name) { calls.delete.push(name); return Promise.resolve(true); },
    },
  };
  const buttons = [];
  const list = {
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(value) {
      this._html = String(value);
      buttons.length = 0;
      const tagRe = /<button\b([^>]*)>/g;
      let match;
      while ((match = tagRe.exec(this._html))) {
        const attrs = {};
        const attrRe = /([\w-]+)="([^"]*)"/g;
        let attr;
        while ((attr = attrRe.exec(match[1]))) attrs[attr[1]] = attr[2];
        const listeners = [];
        buttons.push({
          attrs,
          getAttribute(name) {
            return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
          },
          addEventListener(type, callback) { if (type === 'click') listeners.push(callback); },
          click() { for (const callback of listeners) callback(); },
        });
      }
    },
    querySelectorAll(selector) {
      return selector === '[data-pe-backup-index]' ? buttons.slice() : [];
    },
  };
  const status = { textContent: '' };
  const nodes = { 'pe-backup-list': list, 'pe-backup-status': status };
  const doc = { getElementById: id => nodes[id] || null };
  return { win, doc, list, status, buttons, calls };
}

function createContext(list, status) {
  return { targets: { 'pe-backup-list': list, 'pe-backup-status': status } };
}

function createView(win, doc) {
  return S.createBackupView({
    doc,
    win,
    verifyActionContext: async () => true,
    claimPanePublication: () => true,
  });
}
exports.actualNetReliability = actualNetReliability;
exports.createPreferenceRuntimeFixture = createPreferenceRuntimeFixture;
exports.installPePreferenceClosures = installPePreferenceClosures;
exports.createPreferenceTestState = createPreferenceTestState;
exports.createHeldNativeJsonResponse = createHeldNativeJsonResponse;
exports.jsonResponse = jsonResponse;
exports.createPromptDeleteCausalHarness = createPromptDeleteCausalHarness;
exports.makeHeldNativeJson = makeHeldNativeJson;
exports.createPromptImportBackupHarness = createPromptImportBackupHarness;
exports.preparePromptImportBackupOwner = preparePromptImportBackupOwner;
exports.observePromptImportBackupAction = observePromptImportBackupAction;
exports.setPromptImportBackupOwnerSentinels = setPromptImportBackupOwnerSentinels;
exports.assertPromptImportBackupOwnerSentinels = assertPromptImportBackupOwnerSentinels;
exports.promptImportBackupStateTargets = promptImportBackupStateTargets;
exports.createPromptEditorActionHarness = createPromptEditorActionHarness;
exports.installSeededEditorView = installSeededEditorView;
exports.readPromptActionResponse = readPromptActionResponse;
exports.createFakeDom = createFakeDom;
exports.createContext = createContext;
exports.createView = createView;
