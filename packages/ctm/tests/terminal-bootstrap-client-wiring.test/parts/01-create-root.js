// @test-inputs: ../../../public/js/core/frame-slot.js ../../../public/js/net-reliability.js ../../../public/js/terminal/runtime-12.js ../../../public/js/terminal/runtime-12-b.js ../../../public/js/terminal/runtime-16.js
'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');



// The restore handlers schedule their render check through requestOwnerFrame (core/frame-slot.js).
function frameSlotSource() { return fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'core', 'frame-slot.js'), 'utf8'); }

function functionSourceFrom(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} is missing`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}
function maskedFunctionSourceFrom(source, name) {
  let functions = S.maskedFunctionCache.get(source);
  if (functions?.has(name)) return functions.get(name);
  const masked = S.maskStringsAndComments(source);
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(masked);
  assert.ok(match, `${name} is missing`);
  const span = S.functionSpans(source.slice(match.index))[0];
  assert.ok(span && span.start === 0 && span.name === name, `unterminated ${name}`);
  if (!functions) S.maskedFunctionCache.set(source, functions = new Map());
  functions.set(name, span.text);
  return span.text;
}

async function runRootDraftRestoreDispatch({ serverDelivery, replaceBeforeDispatch }) {
  const fixture = createRootRuntimeFixture();
  await fixture.runtime.prepare();
  const sessions = new Map();
  const sessionA = {};
  sessions.set('same-id', sessionA);
  const lifetime = S.RootDraftLifetime.createRootDraftLifetime({
    access: fixture.runtime.createAccessFacade(), sessions, setTimeout, clearTimeout,
  });
  const contextA = lifetime.createDraft('same-id', sessionA, () => S.TerminalAttachmentDraft.createDraft());
  let releaseQueue;
  const heldQueue = new Promise(resolve => { releaseQueue = resolve; });
  const queues = new Map([['same-id', heldQueue]]);
  const attaches = [];
  let renders = 0;
  const browser = {
    state: { sessions, token: 'root-A-token' },
    window: { TerminalAttachmentDraft: S.TerminalAttachmentDraft, CTM_IMAGE_SERVER_DELIVERY: serverDelivery, console },
    _terminalRootDraftLifetime: lifetime,
    _terminalImageDeliveryQueues: queues,
    _terminalQueueImageWork: null,
    _terminalAttachDraftImageNow: async (...args) => { attaches.push(args); return true; },
    fetch: async () => ({ ok: true, json: async () => ({ images: [{
      attachmentId: 'server-image-A', ownerHostId: 'root-owner-host', ordinal: 1,
      createdAt: '2026-10-10T00:00:00.000Z', previewUrl: '/api/image-preview', state: 'ready',
    }] }) }),
    _terminalRenderAttachmentDraft: () => { renders += 1; },
    _terminalReconcileAttachmentState() {},
    _terminalScheduleDraftRecoverySweep() {},
    _terminalScheduleLegacyAttachmentReconcile() {},
  };
  const restoreFunctions = `${maskedFunctionSourceFrom(S.rawHtml, '_terminalRestoreDraftFromServer')}\n`
    + `${maskedFunctionSourceFrom(S.rawHtml, '_terminalRestoreDraftFromServerOwned')}\n`
    + `${maskedFunctionSourceFrom(S.rawHtml, '_terminalAttachDraftImage')}\n`
    + maskedFunctionSourceFrom(S.runtime12Source, '_terminalQueueImageWork');
  vm.createContext(browser);
  vm.runInContext(`${restoreFunctions}\nthis.restore = _terminalRestoreDraftFromServer; this.queueWork = _terminalQueueImageWork;`, browser);
  browser._terminalQueueImageWork = browser.queueWork;
  await browser.restore('same-id', contextA.draft, contextA);

  let contextB = null;
  if (replaceBeforeDispatch) {
    const sessionB = {};
    sessions.set('same-id', sessionB);
    contextB = lifetime.createDraft('same-id', sessionB, () => S.TerminalAttachmentDraft.createDraft());
  }
  const queued = queues.get('same-id');
  releaseQueue();
  await queued;
  const result = {
    attaches: attaches.length,
    attachContext: attaches[0] && attaches[0][2],
    contextA,
    contextB,
    bCurrent: contextB ? lifetime.current(contextB) : false,
    rendered: renders,
  };
  fixture.runtime.invalidate();
  return result;
}

async function createRootDraftAttachHarness() {
  const fixture = createRootRuntimeFixture();
  await fixture.runtime.prepare();
  const sessions = new Map();
  const sessionA = {};
  sessions.set('same-id', sessionA);
  const lifetime = S.RootDraftLifetime.createRootDraftLifetime({
    access: fixture.runtime.createAccessFacade(), sessions, setTimeout, clearTimeout,
  });
  const contextA = lifetime.createDraft('same-id', sessionA, () => S.TerminalAttachmentDraft.createDraft());
  const attachment = S.TerminalAttachmentDraft.addUploading(contextA.draft, {
    clientId: 'client-A', attachmentId: 'server-image-A', etag: 'etag-A', mode: 'path',
    previewUrl: '/api/image-preview', providerOrder: 1,
  });
  S.TerminalAttachmentDraft.markReady(contextA.draft, attachment.clientId, attachment);
  let resolveNative;
  let rejectNative;
  const counts = { renders: 0, settles: 0, reads: 0, completes: 0, metrics: 0, diagnostics: 0 };
  const browser = {
    state: { sessions, token: 'root-A-token' },
    window: { TerminalAttachmentDraft: S.TerminalAttachmentDraft, console, TerminalImageOrchestration: {} },
    _terminalRootDraftLifetime: lifetime,
    _terminalRequestNativeImageAttach: () => new Promise((resolve, reject) => {
      resolveNative = resolve;
      rejectNative = reject;
    }),
    _terminalComposerReadyForImage: () => true,
    _terminalAttachmentAcknowledgementBaseline: () => ({}),
    _terminalAttachmentClientId: () => 'attempt-A',
    _terminalRenderAttachmentDraft: () => { counts.renders += 1; },
    _terminalSettleAttachmentDeferredInput: () => { counts.settles += 1; },
    _terminalAttachmentMetric: () => { counts.metrics += 1; },
    _terminalReadDraftImage: async () => { counts.reads += 1; return null; },
    _terminalCompleteDraftImageDelivery: async () => { counts.completes += 1; return {}; },
    _terminalPostAttachmentDiagnostic: () => { counts.diagnostics += 1; return Promise.resolve(null); },
    _terminalAttachmentComposerSnapshot: () => ({ known: true, tokens: [], content: '' }),
    _terminalReconcileAttachmentState() {},
  };
  vm.createContext(browser);
  vm.runInContext(`${maskedFunctionSourceFrom(S.rawHtml, '_terminalAttachDraftImageNow')}\nthis.attachNow = _terminalAttachDraftImageNow;`, browser);
  return { fixture, sessions, sessionA, lifetime, contextA, attachment, browser, counts,
    waitForNative: async () => { while (!resolveNative && !rejectNative) await new Promise(resolve => setImmediate(resolve)); },
    resolveNative: value => resolveNative(value),
    rejectNative: error => rejectNative(error),
    replaceWithB() {
      const sessionB = {};
      sessions.set('same-id', sessionB);
      return lifetime.createDraft('same-id', sessionB, () => S.TerminalAttachmentDraft.createDraft());
    },
  };
}

async function runHeldRootDraftHttpBody(kind) {
  const fixture = createRootRuntimeFixture();
  await fixture.runtime.prepare();
  const sessions = new Map();
  const sessionA = {};
  sessions.set('same-id', sessionA);
  const lifetime = S.RootDraftLifetime.createRootDraftLifetime({
    access: fixture.runtime.createAccessFacade(), sessions, setTimeout, clearTimeout,
  });
  const contextA = lifetime.createDraft('same-id', sessionA, () => S.TerminalAttachmentDraft.createDraft());
  const attachment = S.TerminalAttachmentDraft.addUploading(contextA.draft, {
    clientId: 'client-A', attachmentId: 'server-image-A', etag: 'etag-A', previewUrl: '/old-preview',
  });
  S.TerminalAttachmentDraft.markReady(contextA.draft, attachment.clientId, attachment);
  let requestSignal;
  let releaseBody;
  const browser = {
    state: { sessions, token: 'root-A-token' },
    window: { console },
    _terminalRootDraftLifetime: lifetime,
    _terminalFetchWithRetry: null,
    fetch: async (_url, options = {}) => {
      requestSignal = options.signal;
      return { ok: true, json: () => new Promise(resolve => { releaseBody = resolve; }) };
    },
  };
  vm.createContext(browser);
  const source = `${maskedFunctionSourceFrom(S.rawHtml, '_terminalFetchWithRetry')}\n`
    + `${maskedFunctionSourceFrom(S.rawHtml, '_terminalCompleteDraftImageDelivery')}\n`
    + `${maskedFunctionSourceFrom(S.rawHtml, '_terminalReadDraftImage')}\n`
    + 'this.fetchRetry = _terminalFetchWithRetry; this.complete = _terminalCompleteDraftImageDelivery; this.read = _terminalReadDraftImage;';
  vm.runInContext(source, browser);
  browser._terminalFetchWithRetry = browser.fetchRetry;
  const pending = kind === 'complete'
    ? browser.complete('same-id', attachment, 'attempt-A', 'attached', '', 1, {}, contextA)
    : browser.read('same-id', attachment.attachmentId, contextA);
  while (!releaseBody) await new Promise(resolve => setImmediate(resolve));
  const sessionB = {};
  sessions.set('same-id', sessionB);
  const contextB = lifetime.createDraft('same-id', sessionB, () => S.TerminalAttachmentDraft.createDraft());
  browser.state.token = 'root-B-token';
  const abortedBeforeBodyRelease = Boolean(requestSignal && requestSignal.aborted);
  releaseBody({ images: [{ attachmentId: attachment.attachmentId, state: 'attached', previewUrl: '/B-preview' }], previewUrl: '/B-preview' });
  const result = await pending;
  fixture.runtime.invalidate();
  return { result, abortedBeforeBodyRelease, contextA, contextB };
}

// This harness runs the real dashboard functions and root-private runtime.
// `_terminalDeleteServerDraft`/`_terminalRemoveDraftAttachment` and the
// REAL runtime-12 `_terminalDraftUploadOwnership` over a real RootDraftLifetime lease. Only the
// innermost `fetch` is deferred, so a held DELETE response can be released after the root moved on.
// DOM, render, release and metric effects are counter fixtures here; the browser spec covers real focus/rendering.
// The upload-cancel entry point (`_terminalCancelAttachmentUpload`) is the real one too, so a
// cancel-path caller exercises the actual abort-then-DELETE sequence rather than a stub.
async function createRootDraftDeleteHarness(t, { setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout } = {}) {
  const fixture = createRootRuntimeFixture();
  t.after(() => fixture.runtime.invalidate());
  await fixture.runtime.prepare();
  const sessions = new Map();
  const sessionA = {};
  sessions.set('same-id', sessionA);
  const access = fixture.runtime.createAccessFacade();
  const lifetime = S.RootDraftLifetime.createRootDraftLifetime({
    access, sessions, setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn,
  });
  const contextA = lifetime.createDraft('same-id', sessionA, () => S.TerminalAttachmentDraft.createDraft());
  sessionA._terminalAttachmentDraftContext = contextA;
  const attachment = S.TerminalAttachmentDraft.addUploading(contextA.draft, {
    clientId: 'client-A', attachmentId: 'server-A', etag: 'etag-A', mode: 'path', previewUrl: '/preview-A',
  });
  S.TerminalAttachmentDraft.markReady(contextA.draft, attachment.clientId, attachment);
  let resolveEntered;
  const entered = new Promise(resolve => { resolveEntered = resolve; });
  let releaseResponse;
  let rejectResponse;
  const response = new Promise((resolve, reject) => { releaseResponse = resolve; rejectResponse = reject; });
  let requestSignal = null;
  const requests = [];
  const effects = { render: 0, metric: 0, release: 0 };
  // Records the real metric event names in call order (the counters above stay the primary
  // expectation; this only adds the actual event identity for cancel-path assertions).
  const metricEvents = [];
  const extra = { diagnostic: 0, toast: 0, focus: 0 };
  const warnings = [];
  const captureConsole = { warn: (...args) => { warnings.push(args); },
    error: (...args) => { warnings.push(args); } };
  const browser = {
    state: { sessions, token: 'root-A-token' },
    window: { TerminalAttachmentDraft: S.TerminalAttachmentDraft, console: captureConsole, CTMRootPrivateAccess: access },
    console: captureConsole,
    clearTimeout, AbortController,
    document: { getElementById: () => ({ dataset: { sessionId: 'same-id' },
      querySelectorAll: () => [{ dataset: { attachmentId: 'adjacent' }, focus() { extra.focus += 1; } }] }) },
    toast: () => { extra.toast += 1; },
    _terminalRootDraftLifetime: lifetime,
    // Production reads the session's current draft through this accessor, whose first branch is
    // exactly `s._terminalAttachmentDraft` (set by `lifetime.createDraft` above). The DELETE
    // lifetime, the draft module and the ownership helper below are the real ones.
    _terminalAttachmentDraftState: id => sessions.get(id)?._terminalAttachmentDraft,
    _terminalReleaseAttachmentUploadSource: () => { effects.release += 1; },
    _terminalRenderAttachmentDraft: () => { effects.render += 1; },
    _terminalAttachmentMetric: (_id, eventName) => { effects.metric += 1; metricEvents.push(eventName); },
    _terminalPostAttachmentDiagnostic: () => { extra.diagnostic += 1; return Promise.resolve(null); },
    fetch: async (url, options = {}) => {
      requests.push({ url, options });
      requestSignal = options.signal || null;
      resolveEntered();
      return response;
    },
  };
  vm.createContext(browser);
  vm.runInContext(`${maskedFunctionSourceFrom(S.html, '_terminalDeleteServerDraft')}\n`
    + `${maskedFunctionSourceFrom(S.rawHtml, '_terminalRemoveDraftAttachment')}\n`
    + `${maskedFunctionSourceFrom(S.rawHtml, '_terminalCancelAttachmentUpload')}\n`
    + `${maskedFunctionSourceFrom(S.rawHtml, '_terminalDismissAttachment')}\n`
    + `${maskedFunctionSourceFrom(S.rawHtml, '_terminalFocusAfterAttachmentDismiss')}\n`
    + `${maskedFunctionSourceFrom(S.rawHtml, '_terminalDiscardFailedAttachmentsForSend')}\n`
    + `${maskedFunctionSourceFrom(S.runtime12Source, '_terminalDraftUploadOwnership')}\n`
    + 'this.removeDraft = _terminalRemoveDraftAttachment; this.deleteDraft = _terminalDeleteServerDraft;'
    + 'this.cancelUpload = _terminalCancelAttachmentUpload;'
    + 'this.dismissDraft = _terminalDismissAttachment; this.focusAfter = _terminalFocusAfterAttachmentDismiss;'
    + 'this.discardFailed = _terminalDiscardFailedAttachmentsForSend;',
  browser);
  return { fixture, sessions, sessionA, lifetime, contextA, attachment, browser, effects, extra, requests, warnings,
    metricEvents,
    entered, resolveResponse: value => releaseResponse({ json: async () => ({ cancelled: true, dispatchCancelled: true }), ...value }), rejectResponse: error => rejectResponse(error),
    readFetchSignal: () => requestSignal,
    replaceWithB() {
      const sessionB = {};
      sessions.set('same-id', sessionB);
      const contextB = lifetime.createDraft('same-id', sessionB, () => S.TerminalAttachmentDraft.createDraft());
      sessionB._terminalAttachmentDraftContext = contextB;
      return contextB;
    } };
}

function createPromptHashRouteHarness({ openEditorPrompt, promptEditorInitiallyLoaded = true } = {}) {
  const fixture = createRootRuntimeFixture();
  const timers = [];
  const opened = [];
  const lowerCalls = [];
  const location = { hash: '', pathname: '/', search: '' };
  const state = {};
  const lowerEditorOpen = openEditorPrompt || (id => { opened.push(id); return Promise.resolve(true); });
  const context = {
    location,
    history: { replaceState() {} },
    NAV_TARGETS: ['sessions', 'command', 'prompts', 'rules', 'insights', 'permissions', 'review', 'codereview', 'memda', 'models', 'backups', 'worktrees', 'setup'],
    NAV_TARGET_ALIASES: { review: 'codereview' },
    SESSIONS_OVERVIEW_TAB_ID: 'sessions-overview',
    state,
    // The sliced `handleHashRoute` reaches `sessionDisplayText(s, _siShowTitles)` on its
    // `#review=<id>` branch, and the flag is a module-level `let` in public/index.html.
    _siShowTitles: true,
    window: {},
    document: { readyState: 'complete' },
    _rootPrivateRuntime: fixture.runtime,
    _isRootPrivateLeaseCurrent: lease => fixture.runtime.isCurrent(lease),
    navTo(target, options = {}) { if (!options.skipHash) location.hash = `#${target}`; },
    setTimeout(callback, delay) {
      timers.push({ callback, delay });
      return timers.length;
    },
    views: [],
    lowerCalls,
    openEditorPrompt: lowerEditorOpen,
    promptEditorInitiallyLoaded,
  };
  vm.createContext(context);
  vm.runInContext(`let _openPromptSeq = 0;\nconst _peContentLifetime = { openEditorPrompt: (...args) => { lowerCalls.push({ id: args[0], openSequence: args[1] }); return openEditorPrompt(...args); } };\n${S.openPromptWrapperSource}\n${S.openPromptGenerationSource}\nthis.createPromptEditorNamespace = (includeGenerationGetter = true) => { const pe = { state: { currentPromptId: null }, openPrompt, showView: view => { this.views.push(view); } }; if (includeGenerationGetter) pe.getOpenPromptGeneration = getOpenPromptGeneration; return pe; };\nif (promptEditorInitiallyLoaded) this.PE = this.createPromptEditorNamespace();\nthis.openPrompt = openPrompt;\n${functionSource('_parseHashRoute')}\n${functionSource('handleHashRoute')}\nthis.handleHashRoute = handleHashRoute;`, context);
  return { fixture, timers, opened, views: context.views, lowerCalls, location, state,
    handleHashRoute: context.handleHashRoute, openPrompt: context.openPrompt,
    getOpenPromptGeneration: () => context.PE?.getOpenPromptGeneration?.() ?? null,
    attachPromptEditor: (options = {}) => { context.PE = context.createPromptEditorNamespace(options.includeGenerationGetter !== false); } };
}

function functionSource(name) {
  return functionSourceFrom(S.html, name);
}

function createRootRuntimeFixture({ bootstrap = {}, onRetire = () => {} } = {}) {
  const values = new Map();
  const storage = {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  const owner = { authenticated: true, source: 'microsoft-owner-session', isLoopback: false,
    principal: { kind: 'owner' }, ownerSessionId: 'root-bootstrap-test-owner', ownerGeneration: 9 };
  const fetch = async url => url === '/api/auth/identity'
    ? { ok: true, status: 200, json: async () => ({ ok: true, auth: owner, manifest: { ok: true, instanceId: 'root-bootstrap-test-instance', identity: { instanceId: 'root-bootstrap-test-instance' } } }) }
    : { ok: true, status: 200, json: async () => ({ auth: owner }) };
  const window = {
    location: { origin: 'https://root-bootstrap-test.example' }, crypto: S.webcrypto, localStorage: storage,
    CTMPromptOutboxFactory: S.PromptOutbox, PromptSubmissionClient: S.PromptSubmissionClient,
    CTMNetReliability: { delayFor: () => 0 }, _ctmPromptOutboxTrayIds: new Set(),
    toast() {}, MemdaSession: {}, console, clearTimeout,
  };
  const desktopAccess = {
    prepareDesktopAccess: async () => ({ mode: 'owner' }),
    getRawFetch: () => fetch,
    isMutationBlocked: () => false,
  };
  const runtime = S.RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window, desktopAccess, scopeApi: S.PrivateStateScope, bootstrap, onRetire,
  });
  return { runtime, window, storage, values, owner };
}

function createRootReviewPagingTestHarness() {
  const RootReviewActions = require('../../../public/js/root-review-actions');
  const fixture = createRootRuntimeFixture();
  let resolveEntered;
  let releaseBody;
  const entered = new Promise(resolve => { resolveEntered = resolve; });
  const effects = { mounts: 0, markSeen: 0, probes: 0, links: 0, toggle: 0, navReset: 0, reload: 0, errors: 0 };
  let messageFetches = 0;
  const apiFetch = async url => {
    messageFetches += 1;
    const responseBody = String(url).includes('entries=')
      ? { entries: [{ kind: 'assistant_reasoning', stableKey: 'late-A-entry', text: 'private A elision', createdAtMs: 35 }] }
      : { turns: [{ turnId: 'late-A-turn', ordinal: 0, prompt: null, entries: [] }], olderCursor: 'cursor-after-A', hasOlder: true };
    const response = new Response(JSON.stringify(responseBody), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const originalText = response.text.bind(response);
    response.text = () => {
      resolveEntered();
      return new Promise(resolve => { releaseBody = () => originalText().then(resolve); });
    };
    return response;
  };
  const testDocument = {
    getElementById: id => id === 'review-messages' ? container : null,
    createElement: () => ({ type: '', className: '', style: {}, dataset: {}, isConnected: false,
      addEventListener() {}, replaceWith(next) { this.isConnected = false; next.isConnected = true; },
      remove() { this.isConnected = false; } }),
    createDocumentFragment: () => ({ children: [], appendChild(node) { this.children.push(node); } }),
  };
  const containerChildren = [];
  const container = {
    dataset: { sessionId: 'review-A', fetchId: 'fetch-A', projectEntry: 'project-A' },
    scrollHeight: 100, scrollTop: 20, style: {}, _reviewTurnList: [],
    get firstChild() { return containerChildren[0] || null; },
    querySelector(selector) {
      if (selector === ':scope > .review-load-older') return containerChildren.find(node => node.className === 'review-load-older') || null;
      return null;
    },
    contains(node) { return containerChildren.includes(node) || node === this.elisionRow; },
    insertBefore(node) { containerChildren.unshift(node); node.isConnected = true; },
    appendChild(fragment) { containerChildren.push(...(fragment.children || [fragment])); for (const node of fragment.children || [fragment]) node.isConnected = true; },
    attach(node) { this.elisionRow = node; },
  };
  const fakeMR = {
    buildTurns(records) { return records.map(record => ({ turnId: record.turnId, record })); },
    createConversationTurn(turn) { effects.mounts += 1; return { turnId: turn.turnId }; },
    attachTurnOverflowLoaders() {},
    probeImageAttachments() { effects.probes += 1; },
  };
  fixture.window.MR = fakeMR;
  const netBrowser = { fetch: apiFetch, setTimeout, clearTimeout, AbortController, document: testDocument };
  const netContext = vm.createContext({ window: netBrowser });
  vm.runInContext(fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'net-reliability.js'), 'utf8'), netContext);
  const access = fixture.runtime.createAccessFacade();
  const state = { _reviewRequestCounter: 23, reviewingSessionId: 'review-A' };
  const actions = RootReviewActions.create({
    state, document: testDocument, window: fixture.window, console, MR: fakeMR,
    getAccess: () => access,
    loadOlder() {},
    messagesUrl(_sessionId, _project, opts) { return opts.entries ? `/api/session/messages?entries=${encodeURIComponent(opts.entries)}` : `/api/session/messages?before=${encodeURIComponent(opts.before)}`; },
    normalizePage: body => body,
    reliableJsonFetch: netBrowser.reliableJsonFetch,
    toggleToolMsgs() { effects.toggle += 1; },
    reviewPromptNavReset() { effects.navReset += 1; },
    reviewSession() { effects.reload += 1; },
    findRecentSession() { return null; },
    markSeen() { effects.markSeen += 1; },
    linkDocuments() { effects.links += 1; },
    renderPaneError() { effects.errors += 1; },
  });
  const wrapperContext = vm.createContext({ _getRootReviewActions: () => actions });
  const wrapperSource = `${functionSource('_loadOlderReviewMessages')}\n`
    + `${functionSource('_expandReviewElided')}\n`
    + 'this.loadOlder = _loadOlderReviewMessages; this.expandElided = _expandReviewElided;';
  vm.runInContext(wrapperSource, wrapperContext);
  return { ...fixture, access, state, container, actions, wrappers: wrapperContext, effects,
    held: { entered, release: () => releaseBody() }, get messageFetches() { return messageFetches; } };
}

function constStatementSourceFrom(source, name) {
  const start = source.indexOf(`const ${name} = `);
  assert.ok(start >= 0, `${name} is missing`);
  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    const ch = source[index];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ';' && depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function constObjectSourceFrom(source, name) {
  const start = source.indexOf(`const ${name} = {`);
  assert.ok(start >= 0, `${name} is missing`);
  const brace = source.indexOf('{', start);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}' && --depth === 0) return source.slice(start, index + 1) + ';';
  }
  throw new Error(`unterminated ${name}`);
}

function sourceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start >= 0, `${startNeedle} is missing`);
  const end = source.indexOf(endNeedle, start + startNeedle.length);
  assert.ok(end > start, `${endNeedle} does not follow ${startNeedle}`);
  return source.slice(start, end);
}

// Drive the REAL refusal counter + release helper over the REAL bootstrap client.
function loadReservationRuntime({ declared = ['s1'] } = {}) {
  const runtime16 = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-16.js'), 'utf8');
  const { createTerminalBootstrapClient } = require('../../../public/js/terminal-bootstrap-client');
  const sent = [];
  const context = {
    window: { _terminalBootstrapClient: createTerminalBootstrapClient() },
    send: (msg) => { sent.push(msg); return true; },
    _lastDeclaredView: { ids: new Set(declared), activeId: declared[0] || '' },
    Map, state: { sessions: new Map(), _socketGeneration: 1 },
  };
  vm.createContext(context);
  const src = [
    constStatementSourceFrom(S.html, '_bootstrapReservationRefusals'),
    functionSource('_noteBootstrapReservationRefusal'),
    functionSourceFrom(runtime16, '_refuseStateSyncFrameForBootstrapGate'),
    functionSource('_reserveTerminalBootstrap'),
    functionSource('_releaseTerminalBootstrapReservation'),
    functionSourceFrom(runtime16, '_requestStateSyncKeyframe'),
  ].join('\n');
  vm.runInContext(`${src}\nthis.api = { _refuseStateSyncFrameForBootstrapGate, _reserveTerminalBootstrap, _releaseTerminalBootstrapReservation };`, context);
  return { api: context.api, client: context.window._terminalBootstrapClient, sent };
}

// A hand-rolled fake timer queue -- never a real 60s wait, and avoids any question of
// whether node:test's global timer mock reaches into a separate vm realm.
function fakeTimerQueue() {
  let nextTimerId = 1;
  const pending = new Map();
  return {
    setTimeout: (fn, ms) => { const id = nextTimerId++; pending.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { pending.delete(id); },
    fireAll: () => {
      const due = [...pending.entries()];
      pending.clear();
      for (const [, { fn }] of due) fn();
    },
    get size() { return pending.size; },
    // Test-only introspection: the `ms` of the most recently scheduled timer, so a test
    // can assert a re-arm shortened the remaining wait instead of resetting it to the full
    // budget.
    lastMs() {
      const ids = [...pending.keys()];
      const lastId = ids[ids.length - 1];
      return lastId === undefined ? undefined : pending.get(lastId).ms;
    },
  };
}

function loadAwaitingLiveContext(extra = {}) {
  const calls = [];
  const timers = fakeTimerQueue();
  // The helper computes a remaining deadline from two Date.now() reads. A real
  // clock can tick between them, turning the new-socket re-arm contract into a
  // 59,998ms/59,999ms timing assertion instead of testing its state transition.
  const clock = { now: () => 1_000_000 };
  const context = {
    state: { _socketGeneration: 5, activeTab: 's1', sessions: new Map() },
    Date: clock, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    TERMINAL_BOOTSTRAP_AWAITING_LIVE_TIMEOUT_MS: 60_000,
    isSessionVisibleInSplit: () => false,
    send: (msg) => { calls.push(['send', msg]); return true; },
    _clearTerminalBootstrapAttempt: (session, id, reason) => calls.push(['clear', id, reason]),
    _requestTerminalBootstrap: () => true,
    _getSessionSurfaceRuntime: () => ({ markLive: (...args) => calls.push(['markLive', ...args]) }),
    // A follow-up correction: the not-focused branch now also
    // resets the stale bootstrap-retryable flag and repaints the chip. Safe no-op defaults so
    // every OTHER test using this harness doesn't need to know about that -- tests that care
    // override these via `extra`.
    _setSessionRestoreUiState: () => {},
    _renderResumeChip: () => {},
    ...extra,
  };
  vm.createContext(context);
  vm.runInContext(
    `${functionSource('_armTerminalBootstrapAwaitingLive')}\n`
      + `${functionSource('_resolveTerminalBootstrapAwaitingLive')}\n`
      + 'this.arm = _armTerminalBootstrapAwaitingLive; this.resolve = _resolveTerminalBootstrapAwaitingLive;',
    context,
  );
  return { context, calls, timers };
}

function loadNoteTerminalInputRefused(overrides = {}) {
  const toasts = [];
  const outbound = [];
  const timers = fakeTimerQueue();
  const context = {
    module: { exports: null },
    toast: (text, opts) => toasts.push({ text, opts }),
    send: (message) => { outbound.push(message); return true; },
    _renderResumeChip: () => {},
    _reportResumeBeacon: () => {},
    _resumeClientSessionId: (s) => s?.id || s?._id || '',
    Date, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    TERMINAL_INPUT_REFUSED_TOAST_REARM_MS: 10000,
    TERMINAL_INPUT_REFUSED_WINDOW_MS: 10000,
    ...overrides,
  };
  vm.createContext(context);
  vm.runInContext(
    `${constObjectSourceFrom(S.runtime13, 'TERMINAL_BOOTSTRAP_FAILURE_REASON_LABELS')}\n`
      + `${functionSourceFrom(S.runtime13, '_terminalBootstrapFailureReasonLabel')}\n`
      // _noteTerminalInputRefused now calls out to these three helpers (toast copy
      // extraction + the 10s window beacon) instead of inlining the copy table.
      + `${functionSourceFrom(S.runtime13, '_terminalInputRefusedToastCopy')}\n`
      + `${functionSourceFrom(S.runtime13, '_flushTerminalInputRefusedWindow')}\n`
      + `${functionSourceFrom(S.runtime13, '_noteTerminalInputRefusedWindowBeacon')}\n`
      + `${functionSourceFrom(S.runtime13, '_noteTerminalInputRefused')}\n`
      + 'this.note = _noteTerminalInputRefused;',
    context,
  );
  return { note: context.note, toasts, outbound };
}

// A client-side
// terminal-bootstrap failure/clear recorded NOTHING before this -- best-effort, rate-limited
// to one beacon per (session, reason) per 10s, and 'ready'/'manual-retry' (not failures) never
// fire it.
//
// The same beacon now also
// reports the client's own pre-clear facts. `window.TerminalBootstrapClient` is the ACTUAL
// module (not a stub) and `window._terminalBootstrapClient` is a real client instance, so the
// snapshot the beacon reads is the production snapshot -- the one `cancel()` erases a moment
// later. `staleModule: true` drops the module from the sandbox to model a cached
// bundle, whose beacon must keep its old shape rather than throw.
function loadClearedDiagAttempt(options = {}) {
  const sent = [];
  const cancels = [];
  let clock = 1_000_000;
  const client = S.TerminalBootstrapClient.createTerminalBootstrapClient();
  const context = {
    Date: { now: () => clock },
    clearTimeout: () => {},
    window: {
      TerminalBootstrapClient: options.staleModule === true ? undefined : S.TerminalBootstrapClient,
      _terminalBootstrapClient: {
        snapshot: (id) => client.snapshot(id),
        cancel: (id) => { cancels.push(id); client.cancel(id); },
      },
    },
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    _setSessionRestoreUiState: () => {},
    send: (message) => { sent.push(message); return true; },
  };
  vm.createContext(context);
  vm.runInContext(
    `${functionSourceFrom(S.html, '_sendTerminalBootstrapAttemptClearedDiag')}\n`
    + `${functionSourceFrom(S.html, '_clearTerminalBootstrapAttempt')}\n`
    + 'this.clearAttempt = _clearTerminalBootstrapAttempt;',
    context,
  );
  return { clearAttempt: context.clearAttempt, sent, client, cancels, advance: (ms) => { clock += ms; } };
}

// A session-inventory row the server answers
// `session-not-found` for must not be marked pending forever with no client-side deadline, nor
// have its input route declared live before any server proof — otherwise the composer stays
// frozen until reload, with nothing re-requesting bootstrap once the session comes live.

function loadInventoryDeadlineContext() {
  const calls = [];
  const timers = fakeTimerQueue();
  const context = {
    state: { _socketGeneration: 3, sessions: new Map(), activeTab: 's1' },
    Date, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    TERMINAL_BOOTSTRAP_CLIENT_ATTEMPT_TIMEOUT_MS: 12_000,
    TERMINAL_BOOTSTRAP_RETRY_BUDGET: 5,
    // Deterministic: this test exercises the timer/budget ladder, not the jitter curve itself
    // (terminal-bootstrap-client.js's own unit tests cover terminalBootstrapRetryDelayMs).
    terminalBootstrapRetryDelayMs: () => 0,
    isSessionVisibleInSplit: () => false,
    window: {
      CtmSessionTransportState: { serializeSessionInventory: (sessions) => sessions },
      _terminalBootstrapClient: {
        request: (id, seq, procGen, opts) => (
          { type: 'terminal-bootstrap', id, lastAppliedSeq: seq, knownProcessGeneration: procGen, ...opts }
        ),
        cancel: (id) => calls.push(['cancel', id]),
      },
    },
    WebSocket: { OPEN: 1 },
    _sessionTransport: { snapshot: () => ({ state: 'READY' }) },
    send: (msg) => { calls.push(['send', msg]); return true; },
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    _setSessionRestoreUiState: () => {},
    _renderResumeChip: () => {},
    renderSessionList: () => {},
  };
  context.state.ws = { readyState: 1, _ctmHelloReceived: true, send: (payload) => calls.push(['ws-send', payload]) };
  vm.createContext(context);
  vm.runInContext(
    `${functionSourceFrom(S.html, '_sendSessionTransportInventory')}\n`
    + `${functionSourceFrom(S.html, '_armTerminalBootstrapAttemptDeadline')}\n`
    + `${functionSourceFrom(S.html, '_sendTerminalBootstrapAttemptClearedDiag')}\n`
    + `${functionSourceFrom(S.html, '_clearTerminalBootstrapAttempt')}\n`
    + `${functionSourceFrom(S.html, '_terminalBootstrapRequestIsFocused')}\n`
    + `${functionSourceFrom(S.html, '_retryTerminalBootstrapAfterAckFailure')}\n`
    + 'this.sendInventory = _sendSessionTransportInventory;',
    context,
  );
  return { context, calls, timers };
}

// Rebootstrap authority: the live
// incident was opening one new session tab changing the inventory signature, which caused
// _sendSessionTransportInventory to re-send rows for EVERY live session, including ones already
// routed on this socket generation -- the server then re-bootstrapped them, and (via a separate,
// already-fixed server bug) wiped the live tab's geometry authority. A session with a proven live
// route on THIS socket generation and no attempt in flight needs no re-bootstrap.
function loadSkipRoutedSessionsContext() {
  const calls = [];
  const armed = [];
  const context = {
    state: { _socketGeneration: 7, sessions: new Map() },
    window: {
      CtmSessionTransportState: { serializeSessionInventory: (sessions) => sessions },
      _terminalBootstrapClient: {
        request: (id, seq, procGen) => calls.push(['request', id, seq, procGen]),
      },
    },
    WebSocket: { OPEN: 1 },
    _sessionTransport: { snapshot: () => ({ state: 'READY' }) },
    _armTerminalBootstrapAttemptDeadline: (session, id) => armed.push(id),
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    _setSessionRestoreUiState: () => {},
    _renderResumeChip: () => {},
    renderSessionList: () => {},
  };
  context.state.ws = { readyState: 1, send: (payload) => calls.push(['ws-send', JSON.parse(payload)]) };
  vm.createContext(context);
  vm.runInContext(
    `${functionSourceFrom(S.html, '_sendSessionTransportInventory')}\n`
    + 'this.sendInventory = _sendSessionTransportInventory;',
    context,
  );
  return { context, calls, armed };
}

function loadInventoryRouteHonestyContext() {
  const runtime12 = fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-12.js'), 'utf8')
  + fs.readFileSync(path.join(S.__dirname, '..', 'public', 'js', 'terminal', 'runtime-12-b.js'), 'utf8');
  const context = {
    state: { _socketGeneration: 3, sessions: new Map() },
    window: {
      CtmSessionTransportState: { serializeSessionInventory: (sessions) => sessions },
      _terminalBootstrapClient: { request: () => true },
      CtmTerminalInputPolicy: require('../../../public/js/terminal-input-policy.js'),
    },
    WebSocket: { OPEN: 1 },
    _sessionTransport: { snapshot: () => ({ state: 'READY' }) },
    _armTerminalBootstrapAttemptDeadline: () => {},
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    _setSessionRestoreUiState: () => {},
    _renderResumeChip: () => {},
    renderSessionList: () => {},
  };
  context.state.ws = { readyState: 1, _ctmHelloReceived: true, send: () => {} };
  vm.createContext(context);
  vm.runInContext(
    `${functionSourceFrom(S.html, '_sendSessionTransportInventory')}\n`
    + `${functionSourceFrom(runtime12, '_terminalInputOwnershipForSession')}\n`
    + 'this.sendInventory = _sendSessionTransportInventory; this.ownership = _terminalInputOwnershipForSession;',
    context,
  );
  return context;
}

function loadMaybeRearmContext(extra = {}) {
  const calls = [];
  const context = {
    state: { _socketGeneration: 7, activeTab: 's1', sessions: new Map() },
    isSessionVisibleInSplit: () => false,
    normalizeLiveSessionStatus: (status) => String(status || ''),
    _clearTerminalBootstrapAttempt: (session, id, reason, options) => calls.push(['clear', id, reason, options]),
    _requestTerminalBootstrap: (session, id) => { calls.push(['request', id]); return true; },
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    Date,
    ...extra,
  };
  vm.createContext(context);
  vm.runInContext(
    `${constStatementSourceFrom(S.html, 'TERMINAL_BOOTSTRAP_REARM_REASONS')}\n`
    + `${constStatementSourceFrom(S.html, 'TERMINAL_BOOTSTRAP_REARM_MIN_MS')}\n`
    + `${functionSourceFrom(S.html, '_terminalBootstrapRequestIsFocused')}\n`
    + `${functionSourceFrom(S.html, '_terminalBootstrapRearmPreconditionsMet')}\n`
    + `${functionSourceFrom(S.html, '_attemptTerminalBootstrapRearm')}\n`
    + `${functionSourceFrom(S.html, '_maybeRearmTerminalBootstrapFromInventory')}\n`
    + 'this.rearm = _maybeRearmTerminalBootstrapFromInventory;',
    context,
  );
  return { context, calls };
}

function loadMaybeRearmContextWithRealClear(requestReturns) {
  const calls = [];
  const context = {
    state: { _socketGeneration: 7, activeTab: 's1', sessions: new Map() },
    isSessionVisibleInSplit: () => false,
    normalizeLiveSessionStatus: (status) => String(status || ''),
    // Simulate the real _clearTerminalBootstrapAttempt(resetRetry:true, no preserveRoute)
    // side effects this finding is about: the retry latch AND the route generations are wiped
    // before the caller knows whether the request will actually go out.
    _clearTerminalBootstrapAttempt: (session, id, reason, options) => {
      calls.push(['clear', id, reason, options]);
      if (options && options.resetRetry === true) {
        session._terminalBootstrapRetryCount = 0;
        session._terminalBootstrapRetryable = false;
        session._terminalBootstrapFailureReason = '';
      }
      session._stateSyncSequenceSocketGeneration = 0;
      session._terminalRouteBootstrapSocketGeneration = 0;
      session._terminalBootstrapGridLease = null;
    },
    _requestTerminalBootstrap: (session, id) => { calls.push(['request', id]); return requestReturns; },
    _resumeStateForSession: () => ({}),
    _syncTerminalInputOwnership: (session, resumeState) => calls.push(['sync-input', session._id, resumeState]),
    Date,
  };
  vm.createContext(context);
  vm.runInContext(
    `${constStatementSourceFrom(S.html, 'TERMINAL_BOOTSTRAP_REARM_REASONS')}\n`
    + `${constStatementSourceFrom(S.html, 'TERMINAL_BOOTSTRAP_REARM_MIN_MS')}\n`
    + `${functionSourceFrom(S.html, '_terminalBootstrapRequestIsFocused')}\n`
    + `${functionSourceFrom(S.html, '_terminalBootstrapRearmPreconditionsMet')}\n`
    + `${functionSourceFrom(S.html, '_attemptTerminalBootstrapRearm')}\n`
    + `${functionSourceFrom(S.html, '_maybeRearmTerminalBootstrapFromInventory')}\n`
    + 'this.rearm = _maybeRearmTerminalBootstrapFromInventory;',
    context,
  );
  return { context, calls };
}

// The handler emits session-wake-ready phase:'restored' for
// source:'deferred-placeholder' (still parked, no PTY) and source:'create-rollback' (setup
// failed) -- neither is a genuine liveness signal, but the handler applied the full live/banner
// /overlay projection for ANY phase. Only source:'adopted' (or a non-'restored' phase, i.e. the
// original deferred-restore wake) may project live.
function loadSessionLifecycleEventContext() {
  const calls = [];
  const context = {
    state: { sessions: new Map() },
    _applySessionLifecycleState: (s, lifecycleState) => calls.push(['apply-lifecycle', lifecycleState]),
    _invalidateLifecycleRunningState: () => calls.push(['invalidate']),
    _clearSessionRestoreUiState: () => calls.push(['clear-restore-ui']),
    _dismissLoadingOverlay: (s, opts) => calls.push(['dismiss-overlay', opts && opts.authority]),
    _setSessionLifecycleBanner: (s, text, lifecycleState) => calls.push(['banner', text, lifecycleState]),
    _projectSessionLifecycle: () => calls.push(['project-lifecycle']),
    _projectSessionParked: () => calls.push(['project-parked']),
    _clearSessionLifecycle: (s, family) => calls.push(['clear-lifecycle', family]),
    _setSessionRestoreUiState: () => calls.push(['set-restore-ui']),
    _setSessionWakingUi: () => calls.push(['set-waking-ui']),
    _ackLifecycleWakeTuiPaintedAfterFrame: () => calls.push(['ack-tui-painted']),
    _resolveTerminalBootstrapAwaitingLive: (id) => calls.push(['resolve-awaiting-live', id]),
    renderSessionList: () => {},
    renderTabs: () => {},
  };
  vm.createContext(context);
  vm.runInContext(
    `${functionSourceFrom(S.html, 'onSessionLifecycleEvent')}\n`
    + 'this.dispatch = onSessionLifecycleEvent;',
    context,
  );
  return { context, calls };
}

function loadInventoryNarrationContext(extra = {}) {
  const renderSessionListCalls = [];
  const renderChipCalls = [];
  const showLoadingOverlayCalls = [];
  const context = {
    state: {
      _socketGeneration: 5,
      sessions: new Map(),
      ws: null,
    },
    WebSocket: { OPEN: 1 },
    Date,
    _sessionTransport: { snapshot: () => ({ state: 'READY' }) },
    window: {
      CtmSessionTransportState: { serializeSessionInventory: (sessions) => sessions },
      _terminalBootstrapClient: { request: () => {} },
    },
    _armTerminalBootstrapAttemptDeadline: () => {},
    _syncTerminalInputOwnership: () => {},
    _resumeStateForSession: () => ({}),
    renderSessionList: (...args) => renderSessionListCalls.push(args),
    _renderResumeChip: (...args) => renderChipCalls.push(args),
    _showLoadingOverlay: (...args) => showLoadingOverlayCalls.push(args),
    ...extra,
  };
  context.state.ws = context.state.ws || { readyState: 1 };
  vm.createContext(context);
  vm.runInContext(
    functionSource('_setSessionRestoreUiState') + ';'
      + functionSource('_sendSessionTransportInventory') + ';'
      + 'this.sendInventory = _sendSessionTransportInventory;',
    context,
  );
  return { context, renderSessionListCalls, renderChipCalls, showLoadingOverlayCalls };
}
exports.frameSlotSource = frameSlotSource;
exports.functionSourceFrom = functionSourceFrom;
exports.maskedFunctionSourceFrom = maskedFunctionSourceFrom;
exports.runRootDraftRestoreDispatch = runRootDraftRestoreDispatch;
exports.createRootDraftAttachHarness = createRootDraftAttachHarness;
exports.runHeldRootDraftHttpBody = runHeldRootDraftHttpBody;
exports.createRootDraftDeleteHarness = createRootDraftDeleteHarness;
exports.createPromptHashRouteHarness = createPromptHashRouteHarness;
exports.functionSource = functionSource;
exports.createRootRuntimeFixture = createRootRuntimeFixture;
exports.createRootReviewPagingTestHarness = createRootReviewPagingTestHarness;
exports.constStatementSourceFrom = constStatementSourceFrom;
exports.constObjectSourceFrom = constObjectSourceFrom;
exports.sourceBetween = sourceBetween;
exports.loadReservationRuntime = loadReservationRuntime;
exports.fakeTimerQueue = fakeTimerQueue;
exports.loadAwaitingLiveContext = loadAwaitingLiveContext;
exports.loadNoteTerminalInputRefused = loadNoteTerminalInputRefused;
exports.loadClearedDiagAttempt = loadClearedDiagAttempt;
exports.loadInventoryDeadlineContext = loadInventoryDeadlineContext;
exports.loadSkipRoutedSessionsContext = loadSkipRoutedSessionsContext;
exports.loadInventoryRouteHonestyContext = loadInventoryRouteHonestyContext;
exports.loadMaybeRearmContext = loadMaybeRearmContext;
exports.loadMaybeRearmContextWithRealClear = loadMaybeRearmContextWithRealClear;
exports.loadSessionLifecycleEventContext = loadSessionLifecycleEventContext;
exports.loadInventoryNarrationContext = loadInventoryNarrationContext;
